import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager, In, IsNull, Not } from 'typeorm';
import {
  SubscriptionCreditMovement,
  CreditMovementType,
} from './entities/subscription-credit-movement.entity';
import { assertLedgerMatches, cents, creditLots, total } from './credit-ledger';
import {
  OrganisationSubscription,
  SubscriptionStatus,
} from './entities/organisation-subscription.entity';
import {
  SubscriptionInvoice,
  InvoiceStatus,
} from './entities/subscription-invoice.entity';
import {
  SubscriptionPayment,
  SubscriptionPaymentStatus,
} from './entities/subscription-payment.entity';
import { SubscriptionPaymentAllocation } from './entities/subscription-payment-allocation.entity';
import { Audit } from '../audit/entities/audit-log.entity';
import { SubscriptionService } from './subscription.service';
import { BillingAccessService } from './billing-access.service';
import {
  computeNextDueDate,
  dueDeadlineInstant,
  graceEndsInstant,
  toDateOnlyString,
} from './billing-date.util';
import { NoticeOutboxService } from '../notifications/notice-outbox.service';
import { contiguousPaidThrough } from './coverage.util';
import { RecordSubscriptionPaymentDto, ReversePaymentDto } from './dto/record-payment.dto';

@Injectable()
export class SubscriptionPaymentService {
  private readonly logger = new Logger(SubscriptionPaymentService.name);

  constructor(
    @InjectRepository(OrganisationSubscription)
    private readonly subRepo: Repository<OrganisationSubscription>,
    @InjectRepository(SubscriptionInvoice)
    private readonly invRepo: Repository<SubscriptionInvoice>,
    @InjectRepository(SubscriptionPayment)
    private readonly payRepo: Repository<SubscriptionPayment>,
    @InjectRepository(SubscriptionPaymentAllocation)
    private readonly allocRepo: Repository<SubscriptionPaymentAllocation>,
    @InjectRepository(Audit)
    private readonly auditRepo: Repository<Audit>,
    private readonly subscriptionService: SubscriptionService,
    private readonly billingAccess: BillingAccessService,
    private readonly dataSource: DataSource,
    private readonly outbox: NoticeOutboxService,
  ) {}

  async recordPayment(dto: RecordSubscriptionPaymentDto, actorUserId: number) {
    const result = await this.postPayment(dto, actorUserId);
    // The notices were written with the money; delivery happens after commit and is retried if it fails
    await this.outbox.dispatch();
    return result;
  }

  private async queuePaymentNotice(em: EntityManager, pay: SubscriptionPayment) {
    if (pay.status !== 'COMPLETED') return;
    const paid = await em.find(SubscriptionInvoice, {
      where: { subscriptionId: pay.subscriptionId, status: 'PAID' as InvoiceStatus },
    });
    await this.outbox.enqueue(em, {
      tenantId: pay.tenantId,
      eventKey: `payment:${pay.id}`,
      resolve: [
        { types: ['BILLING_REMINDER', 'BILLING_OVERDUE'], resolution: 'Paid', entityIds: paid.map((i) => i.id) },
      ],
      notice: {
        type: 'BILLING_PAYMENT_RECEIVED',
        title: 'Payment received',
        body: `Bingo Vintage recorded your payment of ${pay.currency} ${Number(pay.amount).toLocaleString('en-US')} dated ${pay.paymentDate}.`,
        linkPath: '/dashboard/billing',
        severity: 'success',
        entityType: 'subscription_payment',
        entityId: pay.id,
      },
    });
  }

  private async postPayment(dto: RecordSubscriptionPaymentDto, actorUserId: number) {
    if (dto.amount <= 0) throw new BadRequestException('Amount must be positive');

    return this.dataSource.transaction(async (em) => {
      let sub: OrganisationSubscription | null = null;
      if (dto.subscriptionId) {
        sub = await em.findOne(OrganisationSubscription, {
          where: { id: dto.subscriptionId, tenantId: dto.tenantId },
          lock: { mode: 'pessimistic_write' },
        });
      } else {
        sub = await em.findOne(OrganisationSubscription, {
          where: {
            tenantId: dto.tenantId,
            status: Not(In(['CANCELLED', 'EXPIRED'] as SubscriptionStatus[])),
          },
          lock: { mode: 'pessimistic_write' },
        });
      }
      if (!sub) throw new NotFoundException('No active subscription for this organisation');

      // Idempotency
      if (dto.idempotencyKey) {
        const prior = await em.findOne(SubscriptionPayment, {
          where: { idempotencyKey: dto.idempotencyKey },
        });
        if (prior) {
          if (prior.tenantId !== dto.tenantId) {
            throw new ConflictException('Idempotency key already used');
          }
          return { payment: prior, allocations: [], renewed: false, reactivated: false };
        }
      }

      if (dto.transactionRef) {
        const dup = await em.findOne(SubscriptionPayment, {
          where: { transactionRef: dto.transactionRef, status: 'COMPLETED' },
        });
        if (dup) {
          throw new ConflictException(
            `Transaction reference "${dto.transactionRef}" already recorded`,
          );
        }
      }

      if (dto.currency && dto.currency !== sub.currency) {
        throw new BadRequestException(`Payment currency must be ${sub.currency}`);
      }
      await assertLedgerMatches(em, sub);

      const payment = em.create(SubscriptionPayment, {
        tenantId: dto.tenantId,
        subscriptionId: sub.id,
        amount: dto.amount,
        currency: dto.currency ?? sub.currency,
        paymentDate: dto.paymentDate,
        method: dto.method,
        transactionRef: dto.transactionRef ?? null,
        receiptRef: dto.receiptRef ?? null,
        notes: dto.notes ?? null,
        recordedBy: actorUserId,
        status: 'COMPLETED' as SubscriptionPaymentStatus,
        idempotencyKey: dto.idempotencyKey ?? null,
      });
      const savedPay = await em.save(SubscriptionPayment, payment);

      // Allocate: specific invoice or FIFO open invoices
      let remaining = dto.amount;
      const allocations: SubscriptionPaymentAllocation[] = [];

      let openInvoices: SubscriptionInvoice[];
      if (dto.invoiceId) {
        const inv = await em.findOne(SubscriptionInvoice, {
          where: {
            id: dto.invoiceId,
            subscriptionId: sub.id,
            status: In(['ISSUED', 'PARTIALLY_PAID', 'OVERDUE'] as InvoiceStatus[]),
          },
        });
        if (!inv) throw new NotFoundException('Target invoice not found or not open');
        openInvoices = [inv];
      } else {
        openInvoices = await em.find(SubscriptionInvoice, {
          where: {
            subscriptionId: sub.id,
            status: In(['ISSUED', 'PARTIALLY_PAID', 'OVERDUE'] as InvoiceStatus[]),
          },
          order: { dueDate: 'ASC' },
        });
      }

      for (const inv of openInvoices) {
        if (remaining <= 0) break;
        const need = Number(inv.amountDue) - Number(inv.amountPaid);
        if (need <= 0) continue;
        const allocAmt = Math.min(remaining, need);
        const alloc = em.create(SubscriptionPaymentAllocation, {
          paymentId: savedPay.id,
          invoiceId: inv.id,
          amount: allocAmt,
        });
        await em.save(SubscriptionPaymentAllocation, alloc);
        allocations.push(alloc);

        inv.amountPaid = Number(inv.amountPaid) + allocAmt;
        if (inv.amountPaid >= Number(inv.amountDue) - 0.001) {
          inv.status = 'PAID';
          inv.paidAt = new Date();
        } else {
          inv.status = 'PARTIALLY_PAID';
        }
        await em.save(SubscriptionInvoice, inv);
        remaining -= allocAmt;
      }

      // Overpayment → credit, tagged with the payment it came from
      if (cents(remaining) > 0) {
        await this.addMovement(em, sub, 'CREATED', savedPay.id, null, cents(remaining), actorUserId);
      }

      // Apply any existing credit to still-open invoices
      await this.applyCredit(em, sub, actorUserId);

      // Recalculate outstanding
      await this.subscriptionService.recalculateOutstanding(sub.id, em);
      const refreshed = await em.findOne(OrganisationSubscription, {
        where: { id: sub.id },
      });
      if (!refreshed) throw new NotFoundException('Subscription disappeared');

      // Coverage is recomputed on every payment, including partial ones
      refreshed.paidThroughDate = contiguousPaidThrough(
        await em.find(SubscriptionInvoice, { where: { subscriptionId: sub.id } }),
      );
      await em.save(OrganisationSubscription, refreshed);

      let renewed = false;
      let reactivated = false;

      // If fully settled (no open invoices with balance), advance period
      const stillOpen = await em.count(SubscriptionInvoice, {
        where: {
          subscriptionId: sub.id,
          status: In(['ISSUED', 'PARTIALLY_PAID', 'OVERDUE'] as InvoiceStatus[]),
        },
      });

      // Decided BEFORE the next invoice is issued: that invoice is not yet a debt that keeps access closed
      const settled = stillOpen === 0 && Number(refreshed.outstandingBalance) <= 0.001;
      const wasSuspended = sub.status === 'SUSPENDED';

      if (settled) {
        // Mark paid-through and generate next invoice
        const lastPaid = await em.findOne(SubscriptionInvoice, {
          where: { subscriptionId: sub.id, status: 'PAID' },
          order: { dueDate: 'DESC' },
        });
        if (lastPaid) {
          const nextDue = computeNextDueDate(
            lastPaid.dueDate,
            refreshed.frequency,
            refreshed.recurringDueDay,
            refreshed.customPeriodDays,
          );
          refreshed.nextDueAt = dueDeadlineInstant(nextDue);
          refreshed.status = 'ACTIVE';
          await em.save(OrganisationSubscription, refreshed);

          const nextInv = await this.subscriptionService.issueInvoiceForDue(
            em,
            refreshed,
            nextDue,
            actorUserId,
          );
          await this.subscriptionService.scheduleRemindersForInvoice(
            em,
            refreshed,
            nextInv,
          );
          // New invoice creates outstanding again
          refreshed.outstandingBalance = Number(nextInv.amountDue);
          await em.save(OrganisationSubscription, refreshed);
          renewed = true;
        }
      } else {
        // Update status based on outstanding
        if (Number(refreshed.outstandingBalance) > 0) {
          if (refreshed.status === 'SUSPENDED') {
            // Partial payment does NOT auto-reactivate
          } else if (
            refreshed.nextDueAt &&
            refreshed.nextDueAt.getTime() < Date.now()
          ) {
            refreshed.status = 'OVERDUE';
          } else {
            refreshed.status = 'PAYMENT_DUE';
          }
        }
        await em.save(OrganisationSubscription, refreshed);
      }

      // Reactivation only when fully settled and was suspended
      if (settled && wasSuspended) {
        await this.billingAccess.reactivateAfterSettlement(
          em,
          refreshed,
          actorUserId,
        );
        reactivated = true;
      }

      await em.save(
        Audit,
        em.create(Audit, {
          action: 'SUBSCRIPTION_PAYMENT_RECORDED',
          tableName: 'subscription_payments',
          recordId: savedPay.id,
          user: String(actorUserId),
          tenantId: dto.tenantId,
          description: `Payment ${dto.amount} ${dto.currency ?? sub.currency} recorded (${dto.method}). Allocated to ${allocations.length} invoice(s). Remaining credit applied: ${remaining > 0 ? remaining.toFixed(2) : '0'}`,
          reason: dto.notes ?? null,
        }),
      );
      await this.queuePaymentNotice(em, savedPay);

      return {
        payment: savedPay,
        allocations,
        renewed,
        reactivated,
        outstandingBalance: refreshed.outstandingBalance,
        unappliedCredit: refreshed.unappliedCredit,
      };
    });
  }

  private async addMovement(
    em: EntityManager,
    sub: OrganisationSubscription,
    movementType: CreditMovementType,
    paymentId: number | null,
    invoiceId: number | null,
    amountCents: number,
    actorUserId: number,
  ) {
    await em.save(SubscriptionCreditMovement, em.create(SubscriptionCreditMovement, {
      tenantId: sub.tenantId,
      subscriptionId: sub.id,
      paymentId,
      invoiceId,
      movementType,
      amount: amountCents / 100,
      currency: sub.currency,
      createdBy: actorUserId,
    }));
  }

  /** Spends credit oldest lot first; each use stays linked to its source payment. */
  private async applyCredit(em: EntityManager, sub: OrganisationSubscription, actorUserId: number) {
    const lots = await creditLots(em, sub.id);
    const open = await em.find(SubscriptionInvoice, {
      where: {
        subscriptionId: sub.id,
        status: In(['ISSUED', 'PARTIALLY_PAID', 'OVERDUE'] as InvoiceStatus[]),
      },
      order: { dueDate: 'ASC' },
    });

    for (const inv of open) {
      for (const [paymentId, available] of lots) {
        const use = Math.min(available, cents(inv.amountDue) - cents(inv.amountPaid));
        if (use <= 0) continue;
        lots.set(paymentId, available - use);
        await this.addMovement(em, sub, 'APPLIED', paymentId, inv.id, -use, actorUserId);
        if (paymentId !== null) {
          await em.save(SubscriptionPaymentAllocation, em.create(SubscriptionPaymentAllocation, {
            paymentId, invoiceId: inv.id, amount: use / 100,
          }));
        }
        inv.amountPaid = (cents(inv.amountPaid) + use) / 100;
        if (cents(inv.amountPaid) >= cents(inv.amountDue)) {
          inv.status = 'PAID';
          inv.paidAt = new Date();
        } else {
          inv.status = 'PARTIALLY_PAID';
        }
        await em.save(SubscriptionInvoice, inv);
      }
    }
    sub.unappliedCredit = total(lots) / 100;
    await em.save(OrganisationSubscription, sub);
  }

  async reversePayment(
    paymentId: number,
    dto: ReversePaymentDto,
    actorUserId: number,
  ) {
    const result = await this.dataSource.transaction(async (em) => {
      let pay = await em.findOne(SubscriptionPayment, {
        where: { id: paymentId },
      });
      if (!pay) throw new NotFoundException('Payment not found');
      const sub = await em.findOne(OrganisationSubscription, {
        where: { id: pay.subscriptionId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!sub) throw new NotFoundException('Subscription not found');
      // Re-read now that we hold the lock: another reversal may have just finished
      pay = await em.findOneOrFail(SubscriptionPayment, { where: { id: paymentId } });
      if (pay.status === 'REVERSED') {
        throw new BadRequestException('Payment already reversed');
      }

      // Reverse allocations
      const allocs = await em.find(SubscriptionPaymentAllocation, {
        where: { paymentId: pay.id, reversedAt: IsNull() },
      });
      await assertLedgerMatches(em, sub);
      const lots = await creditLots(em, sub.id);
      const unspent = lots.get(pay.id) ?? 0;
      const unallocated = cents(pay.amount) - allocs.reduce((t, a) => t + cents(a.amount), 0);
      // Pre-ledger overpayments cannot be traced, so never guess
      if (unallocated !== unspent) {
        throw new ConflictException(
          'This payment created credit before lineage was recorded; it needs a manual adjustment',
        );
      }
      if (unspent > 0) {
        await this.addMovement(em, sub, 'REVERSED', pay.id, null, -unspent, actorUserId);
        await em.update(OrganisationSubscription, sub.id, {
          unappliedCredit: (total(lots) - unspent) / 100,
        });
      }
      for (const a of allocs) {
        a.reversedAt = new Date();
        await em.save(SubscriptionPaymentAllocation, a);

        const inv = await em.findOne(SubscriptionInvoice, {
          where: { id: a.invoiceId },
        });
        if (inv && inv.status !== 'VOID' && inv.status !== 'REVERSED') {
          inv.amountPaid = Math.max(0, cents(inv.amountPaid) - cents(a.amount)) / 100;
          if (inv.amountPaid <= 0.001) {
            inv.status = inv.paidAt ? 'ISSUED' : 'ISSUED';
            inv.paidAt = null;
            // Re-evaluate overdue
            if (inv.graceEndsAt && inv.graceEndsAt.getTime() < Date.now()) {
              inv.status = 'OVERDUE';
            }
          } else {
            inv.status = 'PARTIALLY_PAID';
          }
          await em.save(SubscriptionInvoice, inv);
        }
      }

      pay.status = 'REVERSED';
      pay.reversedAt = new Date();
      pay.reversalReason = dto.reason;
      await em.save(SubscriptionPayment, pay);

      // Create reversal marker payment (negative audit trail)
      const reversal = em.create(SubscriptionPayment, {
        tenantId: pay.tenantId,
        subscriptionId: pay.subscriptionId,
        amount: -Number(pay.amount),
        currency: pay.currency,
        paymentDate: toDateOnlyString(new Date()),
        method: pay.method,
        transactionRef: pay.transactionRef
          ? `REV-${pay.transactionRef}`
          : null,
        notes: `Reversal of payment #${pay.id}: ${dto.reason}`,
        recordedBy: actorUserId,
        status: 'REVERSED' as SubscriptionPaymentStatus,
        reversesPaymentId: pay.id,
        reversedAt: new Date(),
        reversalReason: dto.reason,
      });
      await em.save(SubscriptionPayment, reversal);

      await this.subscriptionService.recalculateOutstanding(
        pay.subscriptionId,
        em,
      );

      // Reversal must also restate the next deadline and status
      const after = await em.findOneOrFail(OrganisationSubscription, {
        where: { id: pay.subscriptionId },
      });
      const oldestOpen = await em.findOne(SubscriptionInvoice, {
        where: {
          subscriptionId: after.id,
          status: In(['ISSUED', 'PARTIALLY_PAID', 'OVERDUE'] as InvoiceStatus[]),
        },
        order: { dueDate: 'ASC' },
      });
      if (oldestOpen && ['ACTIVE', 'PAYMENT_DUE', 'OVERDUE'].includes(after.status)) {
        const nextDueAt = dueDeadlineInstant(oldestOpen.dueDate);
        await em.update(OrganisationSubscription, after.id, {
          nextDueAt,
          status: nextDueAt.getTime() < Date.now() ? 'OVERDUE' : 'PAYMENT_DUE',
        });
      }

      // Reversal must also pull coverage back
      await em.update(OrganisationSubscription, pay.subscriptionId, {
        paidThroughDate: contiguousPaidThrough(
          await em.find(SubscriptionInvoice, {
            where: { subscriptionId: pay.subscriptionId },
          }),
        ),
      });

      await em.save(
        Audit,
        em.create(Audit, {
          action: 'SUBSCRIPTION_PAYMENT_REVERSED',
          tableName: 'subscription_payments',
          recordId: pay.id,
          user: String(actorUserId),
          tenantId: pay.tenantId,
          description: `Payment #${pay.id} reversed`,
          reason: dto.reason,
        }),
      );

      await this.outbox.enqueue(em, {
        tenantId: pay.tenantId,
        eventKey: `reversal:${pay.id}`,
        resolve: [
          {
            types: ['BILLING_PAYMENT_RECEIVED'],
            resolution: 'Payment reversed',
            eventKey: `payment:${pay.id}`,
          },
        ],
        notice: {
          type: 'BILLING_PAYMENT_REVERSED',
          title: 'Payment reversed',
          // The reversal reason is an internal note and is deliberately not shown to the organisation
          body: `Bingo Vintage reversed the payment of ${pay.currency} ${Number(pay.amount).toLocaleString('en-US')} dated ${pay.paymentDate}. Check your billing page for the balance now due.`,
          linkPath: '/dashboard/billing',
          severity: 'danger',
          entityType: 'subscription_payment',
          entityId: pay.id,
        },
      });

      return { success: true, paymentId: pay.id };
    });
    await this.outbox.dispatch();
    // Apply the overdue rules now instead of waiting for the next scheduled run, which also retries it
    await this.billingAccess.processOverdueAndSuspend().catch(() => undefined);
    return result;
  }


  /**
   * Super Admin correction of payment metadata only.
   * Never changes amount, allocations, or invoice balances — use reverse + re-record for that.
   */
  async updatePaymentMetadata(
    paymentId: number,
    dto: {
      transactionRef?: string;
      receiptRef?: string;
      notes?: string;
      paymentDate?: string;
      reason: string;
    },
    actorUserId: number,
  ) {
    return this.dataSource.transaction(async (em) => {
      const pay = await em.findOne(SubscriptionPayment, {
        where: { id: paymentId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!pay) throw new NotFoundException('Payment not found');
      if (pay.status === 'REVERSED') {
        throw new BadRequestException('Cannot edit a reversed payment');
      }

      const before = {
        transactionRef: pay.transactionRef,
        receiptRef: pay.receiptRef,
        notes: pay.notes,
        paymentDate: pay.paymentDate,
      };

      if (dto.transactionRef !== undefined) pay.transactionRef = dto.transactionRef;
      if (dto.receiptRef !== undefined) pay.receiptRef = dto.receiptRef;
      if (dto.notes !== undefined) pay.notes = dto.notes;
      if (dto.paymentDate !== undefined) pay.paymentDate = dto.paymentDate as any;

      await em.save(SubscriptionPayment, pay);

      await em.query(
        `INSERT INTO audit (action, table_name, record_id, "user", tenant_id, description, reason, old_values, new_values, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())`,
        [
          'SUBSCRIPTION_PAYMENT_META_UPDATED',
          'subscription_payments',
          pay.id,
          String(actorUserId),
          pay.tenantId,
          'Subscription payment metadata corrected by Super Admin',
          dto.reason,
          JSON.stringify(before),
          JSON.stringify({
            transactionRef: pay.transactionRef,
            receiptRef: pay.receiptRef,
            notes: pay.notes,
            paymentDate: pay.paymentDate,
          }),
        ],
      );

      return { payment: pay, message: 'Payment details updated' };
    });
  }

}
