import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, In, Not } from 'typeorm';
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
  ) {}

  async recordPayment(dto: RecordSubscriptionPaymentDto, actorUserId: number) {
    if (dto.amount <= 0) throw new BadRequestException('Amount must be positive');

    return this.dataSource.transaction(async (em) => {
      // Idempotency
      if (dto.idempotencyKey) {
        const prior = await em.findOne(SubscriptionPayment, {
          where: { idempotencyKey: dto.idempotencyKey },
        });
        if (prior) return { payment: prior, allocations: [], renewed: false, reactivated: false };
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

      let sub: OrganisationSubscription | null = null;
      if (dto.subscriptionId) {
        sub = await em.findOne(OrganisationSubscription, {
          where: { id: dto.subscriptionId, tenantId: dto.tenantId },
        });
      } else {
        sub = await em.findOne(OrganisationSubscription, {
          where: {
            tenantId: dto.tenantId,
            status: Not(In(['CANCELLED', 'EXPIRED'] as SubscriptionStatus[])),
          },
        });
      }
      if (!sub) throw new NotFoundException('No active subscription for this organisation');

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

      // Overpayment → unapplied credit
      if (remaining > 0.001) {
        sub.unappliedCredit = Number(sub.unappliedCredit) + remaining;
      }

      // Apply any existing credit to still-open invoices
      await this.applyCredit(em, sub);

      // Recalculate outstanding
      await this.subscriptionService.recalculateOutstanding(sub.id, em);
      const refreshed = await em.findOne(OrganisationSubscription, {
        where: { id: sub.id },
      });
      if (!refreshed) throw new NotFoundException('Subscription disappeared');

      let renewed = false;
      let reactivated = false;

      // If fully settled (no open invoices with balance), advance period
      const stillOpen = await em.count(SubscriptionInvoice, {
        where: {
          subscriptionId: sub.id,
          status: In(['ISSUED', 'PARTIALLY_PAID', 'OVERDUE'] as InvoiceStatus[]),
        },
      });

      if (stillOpen === 0 && Number(refreshed.outstandingBalance) <= 0.001) {
        // Mark paid-through and generate next invoice
        const lastPaid = await em.findOne(SubscriptionInvoice, {
          where: { subscriptionId: sub.id, status: 'PAID' },
          order: { dueDate: 'DESC' },
        });
        if (lastPaid) {
          refreshed.paidThroughDate = lastPaid.periodEnd;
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
      if (
        stillOpen === 0 &&
        Number(refreshed.outstandingBalance) <= 0.001 &&
        (sub.status === 'SUSPENDED' || refreshed.status === 'SUSPENDED')
      ) {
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

  private async applyCredit(em: any, sub: OrganisationSubscription) {
    let credit = Number(sub.unappliedCredit);
    if (credit <= 0) return;

    const open = await em.find(SubscriptionInvoice, {
      where: {
        subscriptionId: sub.id,
        status: In(['ISSUED', 'PARTIALLY_PAID', 'OVERDUE'] as InvoiceStatus[]),
      },
      order: { dueDate: 'ASC' },
    });

    for (const inv of open) {
      if (credit <= 0) break;
      const need = Number(inv.amountDue) - Number(inv.amountPaid);
      if (need <= 0) continue;
      const use = Math.min(credit, need);
      inv.amountPaid = Number(inv.amountPaid) + use;
      if (inv.amountPaid >= Number(inv.amountDue) - 0.001) {
        inv.status = 'PAID';
        inv.paidAt = new Date();
      } else {
        inv.status = 'PARTIALLY_PAID';
      }
      await em.save(SubscriptionInvoice, inv);
      credit -= use;
    }
    sub.unappliedCredit = credit;
    await em.save(OrganisationSubscription, sub);
  }

  async reversePayment(
    paymentId: number,
    dto: ReversePaymentDto,
    actorUserId: number,
  ) {
    return this.dataSource.transaction(async (em) => {
      const pay = await em.findOne(SubscriptionPayment, {
        where: { id: paymentId },
      });
      if (!pay) throw new NotFoundException('Payment not found');
      if (pay.status === 'REVERSED') {
        throw new BadRequestException('Payment already reversed');
      }

      // Reverse allocations
      const allocs = await em.find(SubscriptionPaymentAllocation, {
        where: { paymentId: pay.id, reversedAt: null as any },
      });
      for (const a of allocs) {
        a.reversedAt = new Date();
        await em.save(SubscriptionPaymentAllocation, a);

        const inv = await em.findOne(SubscriptionInvoice, {
          where: { id: a.invoiceId },
        });
        if (inv && inv.status !== 'VOID' && inv.status !== 'REVERSED') {
          inv.amountPaid = Math.max(0, Number(inv.amountPaid) - Number(a.amount));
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

      return { success: true, paymentId: pay.id };
    });
  }
}
