import {
  Injectable, BadRequestException, ForbiddenException, NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository, EntityManager } from 'typeorm';
import { FinTransaction, FinTxnStatus, FinTxnType } from './entities/fin-transaction.entity';
import { ClientDeposit, DepositStatus } from './entities/client-deposit.entity';
import { DepositAllocation } from './entities/deposit-allocation.entity';
import { FieldCollection } from './entities/field-collection.entity';
import { RemittanceBatch } from './entities/remittance-batch.entity';
import { FinCategory } from './entities/fin-category.entity';
import { CashDrawerService } from '../cash-drawers/cash-drawers.service';
import { JournalPosterService } from '../finance-core/journal-poster.service';
import { AuditService } from '../audit/audit.service';
import { kampalaDateString } from '../../common/utils/kampala-time';
import { NotificationsService } from '../notifications/notifications.service';
import { CashDrawer } from '../cash-drawers/entities/cash-drawer.entity';
import { Loan } from '../loans/entities/loan.entity';
import { assertPaymentDateNotFuture } from '../../common/utils/payment-date';
import { fromMinor, toMinor } from '../finance-core/money.util';
import {
  OperationAccounts, MappedLine, journalTypeFor, mapTransactionLines, mapRemittanceLines,
} from './fin-journal-mapping';

export interface ReceiveMoneyInput {
  tenantId: number;
  branchId?: number | null;
  amount: number;
  type: FinTxnType;
  categoryId?: number;
  clientId?: number;
  cashDrawerId?: number;
  reference: string;
  idempotencyKey: string;
  description?: string;
  reason?: string;
  txnDate?: string;
  createdById?: number;
}

/** Types an operator may request directly. Refunds, transfers, field collections and remittances have their own workflows. */
const DIRECT_TYPES: ReadonlySet<FinTxnType> = new Set([
  FinTxnType.MONEY_IN, FinTxnType.MONEY_OUT, FinTxnType.DEPOSIT, FinTxnType.FINE, FinTxnType.OTHER,
]);
const INFLOW_TYPES: ReadonlySet<FinTxnType> = new Set([
  FinTxnType.MONEY_IN, FinTxnType.OTHER, FinTxnType.FINE, FinTxnType.DEPOSIT,
]);

interface AccountRow { id: number; type: string; subtype: string; confirmed_at: Date | null }

@Injectable()
export class FinancialOperationsService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(FinTransaction) private readonly txnRepo: Repository<FinTransaction>,
    @InjectRepository(ClientDeposit) private readonly depositRepo: Repository<ClientDeposit>,
    @InjectRepository(DepositAllocation) private readonly allocRepo: Repository<DepositAllocation>,
    @InjectRepository(FieldCollection) private readonly fieldRepo: Repository<FieldCollection>,
    @InjectRepository(RemittanceBatch) private readonly remitRepo: Repository<RemittanceBatch>,
    @InjectRepository(FinCategory) private readonly catRepo: Repository<FinCategory>,
    private readonly drawers: CashDrawerService,
    private readonly journals: JournalPosterService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  // ═════════════════════════════════════════════════════════════════════════
  //  1. Requests (the maker). Nothing touches a drawer or the ledger here.
  // ═════════════════════════════════════════════════════════════════════════

  /**
   * Records a money movement as PENDING_APPROVAL. Nothing touches a cash drawer or the ledger and no client
   * deposit exists until a DIFFERENT user approves it (approveTransaction): maker-checker, decision D4.
   */
  async receiveMoney(input: ReceiveMoneyInput): Promise<FinTransaction> {
    this.assertBasics(input.tenantId, input.reference, input.idempotencyKey);
    if (!DIRECT_TYPES.has(input.type)) {
      throw new BadRequestException(`${input.type} cannot be recorded here; use its own workflow (refund, transfer, field collection or remittance)`);
    }
    const amount = fromMinor(toMinor(input.amount, 'Amount'));
    if (Number(amount) <= 0) throw new BadRequestException('Amount must be positive');
    if (input.txnDate) assertPaymentDateNotFuture(input.txnDate, 'Transaction date');

    const existing = await this.txnRepo.findOne({
      where: { tenantId: input.tenantId, idempotencyKey: input.idempotencyKey },
    });
    if (existing) return existing;

    if (input.type === FinTxnType.DEPOSIT && !input.clientId) {
      throw new BadRequestException('A deposit must be linked to a client');
    }

    const saved = await this.dataSource.transaction(async (manager) => {
      if (input.clientId) await this.assertClientInTenant(manager, input.clientId, input.tenantId);
      if (input.categoryId) await this.loadCategory(manager, input.categoryId, input.tenantId);
      if (input.cashDrawerId) await this.lockUsableDrawer(manager, input.cashDrawerId, input.tenantId);

      const saved = await manager.save(manager.create(FinTransaction, {
        tenantId: input.tenantId,
        branchId: input.branchId ?? null,
        type: input.type,
        status: FinTxnStatus.PENDING_APPROVAL,
        amount: Number(amount),
        categoryId: input.categoryId ?? null,
        clientId: input.clientId ?? null,
        cashDrawerId: input.cashDrawerId ?? null,
        reference: input.reference.trim(),
        idempotencyKey: input.idempotencyKey,
        description: input.description ?? null,
        reason: input.reason ?? null,
        createdById: input.createdById ?? null,
        txnDate: input.txnDate || kampalaDateString(),
      }));
      await this.audit.logAction({
        action: 'FIN_TXN_CREATED', tableName: 'fin_transactions', recordId: saved.id, tenantId: input.tenantId,
        branchId: input.branchId, reason: input.reason, user: String(input.createdById ?? ''),
        description: `${input.type} ${amount} ref=${input.reference}`,
      });
      return saved;
    });
    await this.announcePending(saved);
    return saved;
  }

  /**
   * Request a refund of an unallocated deposit. The payout is NOT made here: a different user must approve it
   * (decision D3), and availability and drawer funds are re-checked at that moment.
   */
  async refundDeposit(params: {
    tenantId: number; depositId: number; amount: number; cashDrawerId?: number;
    reference: string; idempotencyKey: string; reason?: string; createdById?: number;
  }): Promise<FinTransaction> {
    this.assertBasics(params.tenantId, params.reference, params.idempotencyKey);
    const amount = Number(fromMinor(toMinor(params.amount, 'Refund amount')));
    if (!(amount > 0)) throw new BadRequestException('Refund amount must be positive');
    if (!params.cashDrawerId) throw new BadRequestException('A cash drawer is required: a refund pays money out');
    if (!params.reason || params.reason.trim().length < 10) {
      throw new BadRequestException('A reason of at least 10 characters is required for a refund');
    }
    const reason = params.reason.trim();

    const saved = await this.dataSource.transaction(async (manager) => {
      const existing = await manager.findOne(FinTransaction, {
        where: { tenantId: params.tenantId, idempotencyKey: params.idempotencyKey },
      });
      if (existing) return existing;

      const dep = await this.lockDeposit(manager, params.depositId, params.tenantId);
      const pending = await this.pendingRefundTotalMinor(manager, dep.id);
      const availableMinor = this.availableMinor(dep) - pending;
      if (toMinor(amount) > availableMinor) {
        throw new BadRequestException(`Refund exceeds the available ${fromMinor(availableMinor)} (after refunds already awaiting approval)`);
      }
      await this.lockUsableDrawer(manager, params.cashDrawerId, params.tenantId);

      const saved = await manager.save(manager.create(FinTransaction, {
        tenantId: params.tenantId, branchId: dep.branchId, type: FinTxnType.REFUND,
        status: FinTxnStatus.PENDING_APPROVAL, amount, clientId: dep.clientId, depositId: dep.id,
        cashDrawerId: params.cashDrawerId, reference: params.reference.trim(), idempotencyKey: params.idempotencyKey,
        reason: reason, createdById: params.createdById ?? null, txnDate: kampalaDateString(),
      }));
      await this.audit.logAction({
        action: 'DEPOSIT_REFUND_REQUESTED', tableName: 'client_deposits', recordId: dep.id, tenantId: params.tenantId,
        branchId: dep.branchId, user: String(params.createdById ?? ''), reason: params.reason,
        description: `Refund of ${fromMinor(toMinor(amount))} requested from drawer ${params.cashDrawerId}`,
      });
      return saved;
    });
    await this.announcePending(saved);
    return saved;
  }

  /**
   * Request a cash/bank transfer. Exactly one source and one destination, each either a cash drawer or a bank
   * account. A transfer is neither income nor expense; the physical cash moves only when it is approved.
   */
  async createTransfer(params: {
    tenantId: number; branchId?: number | null; amount: number;
    fromDrawerId?: number; fromAccountId?: number; toDrawerId?: number; toAccountId?: number;
    reference: string; idempotencyKey: string; reason?: string; createdById?: number; txnDate?: string;
  }): Promise<FinTransaction> {
    this.assertBasics(params.tenantId, params.reference, params.idempotencyKey);
    const amount = Number(fromMinor(toMinor(params.amount, 'Amount')));
    if (!(amount > 0)) throw new BadRequestException('Amount must be positive');
    if (!!params.fromDrawerId === !!params.fromAccountId) throw new BadRequestException('Give exactly one source: a drawer or a bank account');
    if (!!params.toDrawerId === !!params.toAccountId) throw new BadRequestException('Give exactly one destination: a drawer or a bank account');
    if (params.fromDrawerId && params.fromDrawerId === params.toDrawerId) throw new BadRequestException('Source and destination drawer are the same');
    if (params.fromAccountId && params.fromAccountId === params.toAccountId) throw new BadRequestException('Source and destination account are the same');
    if (!params.reason || params.reason.trim().length < 5) throw new BadRequestException('A reason is required for a transfer');
    const reason = params.reason.trim();
    if (params.txnDate) assertPaymentDateNotFuture(params.txnDate, 'Transfer date');

    const saved = await this.dataSource.transaction(async (manager) => {
      const existing = await manager.findOne(FinTransaction, {
        where: { tenantId: params.tenantId, idempotencyKey: params.idempotencyKey },
      });
      if (existing) return existing;

      const accts = await this.loadAccounts(manager, params.tenantId);
      const resolve = async (drawerId?: number, accountId?: number): Promise<number> => {
        if (drawerId) {
          await this.lockUsableDrawer(manager, drawerId, params.tenantId);
          const id = accts.map.cashDrawer;
          if (!id) throw new BadRequestException('No cash drawer control account is set up for this tenant');
          return id;
        }
        const acc = accts.rows.find((r) => r.id === accountId);
        if (!acc) throw new BadRequestException('Account not found for this tenant');
        if (acc.subtype !== 'BANK') throw new BadRequestException('Only bank accounts can be a transfer endpoint; use a drawer for cash');
        return acc.id;
      };
      const fromAccount = await resolve(params.fromDrawerId, params.fromAccountId);
      const toAccount = await resolve(params.toDrawerId, params.toAccountId);

      const saved = await manager.save(manager.create(FinTransaction, {
        tenantId: params.tenantId, branchId: params.branchId ?? null, type: FinTxnType.TRANSFER,
        status: FinTxnStatus.PENDING_APPROVAL, amount, fromAccountId: fromAccount, toAccountId: toAccount,
        fromDrawerId: params.fromDrawerId ?? null, toDrawerId: params.toDrawerId ?? null,
        reference: params.reference.trim(), idempotencyKey: params.idempotencyKey, reason: reason,
        createdById: params.createdById ?? null, txnDate: params.txnDate || kampalaDateString(),
      }));
      await this.audit.logAction({
        action: 'FIN_TRANSFER_REQUESTED', tableName: 'fin_transactions', recordId: saved.id, tenantId: params.tenantId,
        branchId: params.branchId, user: String(params.createdById ?? ''), reason: params.reason,
        description: `Transfer ${fromMinor(toMinor(amount))} ref=${params.reference}`,
      });
      return saved;
    });
    await this.announcePending(saved);
    return saved;
  }

  /**
   * Request the reversal of a POSTED transaction. A reversal is a linked, approved transaction with the opposite
   * effect on the drawer and the ledger; the original is never edited or deleted.
   */
  async requestReversal(params: { tenantId: number; txnId: number; userId: number; reason: string }): Promise<FinTransaction> {
    if (!params.reason || params.reason.trim().length < 10) {
      throw new BadRequestException('A reversal needs a reason of at least 10 characters');
    }
    const saved = await this.dataSource.transaction(async (manager) => {
      const orig = await this.lockTxn(manager, params.txnId, params.tenantId);
      if (orig.status !== FinTxnStatus.POSTED) throw new BadRequestException(`Only a POSTED transaction can be reversed (status is ${orig.status})`);
      if (orig.reversalOfId) throw new BadRequestException('A reversal cannot itself be reversed');
      if (orig.type === FinTxnType.REMITTANCE || orig.type === FinTxnType.FIELD_COLLECTION) {
        throw new BadRequestException('Remittances are corrected through the remittance discrepancy process, not by reversal');
      }
      if (!orig.journalId && !this.isSameLedgerTransfer(orig)) {
        throw new BadRequestException('This transaction has no journal and cannot be reversed automatically');
      }

      const existing = await manager.findOne(FinTransaction, { where: { tenantId: params.tenantId, reversalOfId: orig.id } });
      if (existing) return existing;

      const saved = await manager.save(manager.create(FinTransaction, {
        tenantId: orig.tenantId, branchId: orig.branchId, type: orig.type, status: FinTxnStatus.PENDING_APPROVAL,
        amount: orig.amount, categoryId: orig.categoryId, clientId: orig.clientId, depositId: orig.depositId,
        cashDrawerId: orig.cashDrawerId, fromAccountId: orig.fromAccountId, toAccountId: orig.toAccountId,
        fromDrawerId: orig.fromDrawerId, toDrawerId: orig.toDrawerId,
        reference: `REV-${orig.reference}`.slice(0, 64), idempotencyKey: `reverse-txn:${orig.id}`,
        reason: params.reason.trim(), createdById: params.userId, reversalOfId: orig.id, txnDate: kampalaDateString(),
      }));
      await this.audit.logAction({
        action: 'FIN_TXN_REVERSAL_REQUESTED', tableName: 'fin_transactions', recordId: orig.id, tenantId: orig.tenantId,
        branchId: orig.branchId, user: String(params.userId), reason: params.reason,
        description: `Reversal ${saved.id} requested for ${orig.type} ${orig.amount} ref=${orig.reference}`,
      });
      return saved;
    });
    await this.announcePending(saved);
    return saved;
  }

  // ═════════════════════════════════════════════════════════════════════════
  //  2. Approval = posting (the checker)
  // ═════════════════════════════════════════════════════════════════════════

  /**
   * Approve and post a pending transaction. The approver must differ from the creator. Posting applies the drawer
   * movement, the sub-ledger effect (deposit / refund) and the journal in ONE database transaction; if any part
   * fails (for example the chart of accounts is not confirmed) nothing is applied.
   */
  async approveTransaction(params: { tenantId: number; txnId: number; approverId: number }): Promise<FinTransaction> {
    return this.dataSource.transaction(async (manager) => {
      const txn = await this.lockTxn(manager, params.txnId, params.tenantId);
      if (txn.status === FinTxnStatus.POSTED) return txn; // idempotent replay
      if (txn.status !== FinTxnStatus.PENDING_APPROVAL) {
        throw new BadRequestException(`A ${txn.status} transaction cannot be approved`);
      }
      if (!txn.createdById) throw new BadRequestException('This transaction has no recorded creator and cannot be approved');
      if (txn.createdById === params.approverId) {
        throw new ForbiddenException('A transaction cannot be approved by the user who created it');
      }

      const now = new Date();
      txn.status = FinTxnStatus.POSTED;
      txn.approvedById = params.approverId; txn.approvedAt = now;
      txn.postedById = params.approverId; txn.postedAt = now;
      await manager.save(txn);

      if (txn.reversalOfId) await this.postReversal(manager, txn, params.approverId);
      else await this.postForward(manager, txn, params.approverId);

      await this.audit.logAction({
        action: txn.reversalOfId ? 'FIN_TXN_REVERSED' : 'FIN_TXN_POSTED', tableName: 'fin_transactions',
        recordId: txn.id, tenantId: txn.tenantId, branchId: txn.branchId, user: String(params.approverId),
        description: `${txn.type} ${txn.amount} ref=${txn.reference} approved by ${params.approverId}`,
      });
      return txn;
    });
  }

  async rejectTransaction(params: { tenantId: number; txnId: number; userId: number; reason: string }): Promise<FinTransaction> {
    if (!params.reason || params.reason.trim().length < 5) throw new BadRequestException('A reason is required to reject');
    return this.dataSource.transaction(async (manager) => {
      const txn = await this.lockTxn(manager, params.txnId, params.tenantId);
      if (txn.status === FinTxnStatus.REJECTED) return txn;
      if (txn.status !== FinTxnStatus.PENDING_APPROVAL) throw new BadRequestException(`A ${txn.status} transaction cannot be rejected`);
      txn.status = FinTxnStatus.REJECTED;
      txn.reason = `${txn.reason ? txn.reason + ' | ' : ''}Rejected: ${params.reason.trim()}`;
      await manager.save(txn);
      await this.audit.logAction({
        action: 'FIN_TXN_REJECTED', tableName: 'fin_transactions', recordId: txn.id, tenantId: txn.tenantId,
        branchId: txn.branchId, user: String(params.userId), reason: params.reason,
      });
      return txn;
    });
  }

  // ═════════════════════════════════════════════════════════════════════════
  //  3. Deposits
  // ═════════════════════════════════════════════════════════════════════════

  /** Allocate a held deposit to a loan (down-payment). Locks the deposit row; exact amounts. */
  async allocateDeposit(params: {
    tenantId: number; depositId: number; amount: number; loanId?: number; createdById?: number;
  }): Promise<DepositAllocation> {
    const allocMinor = toMinor(params.amount, 'Allocation amount');
    if (allocMinor <= 0n) throw new BadRequestException('Allocation amount must be positive');
    const allocAmount = Number(fromMinor(allocMinor));

    return this.dataSource.transaction(async (manager) => {
      const dep = await this.lockDeposit(manager, params.depositId, params.tenantId);
      if (dep.status === DepositStatus.REVERSED) throw new BadRequestException('This deposit was reversed');

      if (params.loanId) {
        const loan = await manager.findOne(Loan, { where: { id: params.loanId, tenantId: params.tenantId } });
        if (!loan) throw new BadRequestException('Loan not found for this tenant');
        if (loan.clientId !== dep.clientId) throw new BadRequestException('The deposit belongs to a different client than the loan');
      }

      const pending = await this.pendingRefundTotalMinor(manager, dep.id);
      const availableMinor = this.availableMinor(dep) - pending;
      if (allocMinor > availableMinor) {
        throw new BadRequestException(`Over-allocation: available ${fromMinor(availableMinor)}, requested ${fromMinor(allocMinor)}`);
      }

      dep.amountAllocated = Number(fromMinor(toMinor(dep.amountAllocated) + allocMinor));
      dep.status = this.availableMinor(dep) === 0n ? DepositStatus.FULLY_ALLOCATED : DepositStatus.PARTIALLY_ALLOCATED;
      await manager.save(dep);

      const savedAlloc = await manager.save(manager.create(DepositAllocation, {
        tenantId: params.tenantId, depositId: dep.id, loanId: params.loanId ?? null, amount: allocAmount,
        allocationType: 'DOWN_PAYMENT', createdById: params.createdById ?? null,
      }));
      await this.audit.logAction({
        action: 'DEPOSIT_ALLOCATED', tableName: 'client_deposits', recordId: dep.id, tenantId: params.tenantId,
        branchId: dep.branchId, user: String(params.createdById ?? ''),
        description: `Allocated ${fromMinor(allocMinor)}${params.loanId ? ` to loan ${params.loanId}` : ''}`,
      });
      return savedAlloc;
    });
  }

  // ═════════════════════════════════════════════════════════════════════════
  //  4. Field collections and remittances
  //     Collected money stays OFFICER-HELD (not branch cash, not in any drawer, not in the ledger) until a cashier
  //     confirms the amount actually received. Only then do the drawer and the journal move.
  // ═════════════════════════════════════════════════════════════════════════

  async recordFieldCollection(p: {
    tenantId: number; branchId?: number | null; officerId: number; amount: number;
    collectionType: 'FINE' | 'OTHER_INCOME'; categoryId?: number; clientId?: number; reference: string;
    collectionDate?: string; method?: string; notes?: string;
  }): Promise<FieldCollection> {
    if (!p.reference?.trim()) throw new BadRequestException('A receipt/reference is required');
    if (p.collectionType !== 'FINE' && p.collectionType !== 'OTHER_INCOME') {
      throw new BadRequestException('A field collection is a FINE or OTHER_INCOME. Loan repayments go through the normal payment workflow and deposits through a drawer.');
    }
    const amount = Number(fromMinor(toMinor(p.amount, 'Amount')));
    if (!(amount > 0)) throw new BadRequestException('Amount must be positive');
    const date = p.collectionDate || kampalaDateString();
    assertPaymentDateNotFuture(date, 'Collection date');

    return this.dataSource.transaction(async (manager) => {
      const existing = await manager.findOne(FieldCollection, { where: { tenantId: p.tenantId, reference: p.reference.trim() } });
      if (existing) {
        if (existing.officerId !== p.officerId) throw new BadRequestException('That reference is already used');
        return existing;
      }
      if (p.clientId) await this.assertClientInTenant(manager, p.clientId, p.tenantId);
      if (p.categoryId) await this.loadCategory(manager, p.categoryId, p.tenantId);

      const saved = await manager.save(manager.create(FieldCollection, {
        tenantId: p.tenantId, branchId: p.branchId ?? null, officerId: p.officerId, collectionDate: date,
        amount, status: 'HELD', collectionType: p.collectionType, categoryId: p.categoryId ?? null,
        clientId: p.clientId ?? null, reference: p.reference.trim(), method: p.method || 'CASH',
        notes: p.notes ?? null, createdById: p.officerId,
      }));
      await this.audit.logAction({
        action: 'FIELD_COLLECTION_RECORDED', tableName: 'field_collections', recordId: saved.id, tenantId: p.tenantId,
        branchId: p.branchId, user: String(p.officerId), description: `${p.collectionType} ${fromMinor(toMinor(amount))} ref=${p.reference}`,
      });
      return saved;
    });
  }

  /** The officer bundles HELD collections into a remittance batch and hands the cash to a cashier. */
  async createRemittance(p: { tenantId: number; branchId?: number | null; officerId: number; collectionIds: number[] }): Promise<RemittanceBatch> {
    const ids = [...new Set((p.collectionIds ?? []).map(Number).filter(Number.isInteger))];
    if (ids.length === 0) throw new BadRequestException('Select at least one collection');

    return this.dataSource.transaction(async (manager) => {
      const rows = await manager
        .createQueryBuilder(FieldCollection, 'c')
        .setLock('pessimistic_write')
        .where('c.id IN (:...ids) AND c.tenant_id = :t AND c.officer_id = :o AND c.status = :s',
          { ids, t: p.tenantId, o: p.officerId, s: 'HELD' })
        .getMany();
      if (rows.length !== ids.length) {
        throw new BadRequestException('Some collections are not yours, not held, or already in a remittance');
      }
      const total = rows.reduce((s, r) => s + toMinor(r.amount), 0n);

      const batch = await manager.save(manager.create(RemittanceBatch, {
        tenantId: p.tenantId, branchId: p.branchId ?? null, officerId: p.officerId,
        totalAmount: Number(fromMinor(total)), status: 'SUBMITTED', submittedAt: new Date(), createdById: p.officerId,
      }));
      await manager.update(FieldCollection, ids, { status: 'IN_BATCH', remittanceId: batch.id });
      await this.audit.logAction({
        action: 'REMITTANCE_SUBMITTED', tableName: 'remittance_batches', recordId: batch.id, tenantId: p.tenantId,
        branchId: p.branchId, user: String(p.officerId), description: `Declared ${fromMinor(total)} for ${ids.length} collection(s)`,
      });
      return batch;
    });
  }

  /**
   * The cashier confirms what was actually received. The cash enters the drawer for the ACTUAL amount only; any
   * shortage remains with the officer and is raised as a discrepancy. The receiver must not be the officer.
   */
  async confirmRemittance(p: {
    tenantId: number; batchId: number; actualAmount: number; cashDrawerId: number; confirmerId: number; explanation?: string;
  }): Promise<RemittanceBatch> {
    const actualMinor = toMinor(p.actualAmount, 'Amount received');
    if (actualMinor <= 0n) throw new BadRequestException('The amount received must be positive');

    let completedNow = false;
    const batch = await this.dataSource.transaction(async (manager) => {
      const batch = await manager
        .createQueryBuilder(RemittanceBatch, 'b')
        .setLock('pessimistic_write')
        .where('b.id = :id AND b.tenant_id = :t', { id: p.batchId, t: p.tenantId })
        .getOne();
      if (!batch) throw new NotFoundException('Remittance not found');
      if (batch.status === 'COMPLETED') return batch;
      if (batch.status !== 'SUBMITTED') throw new BadRequestException(`A ${batch.status} remittance cannot be confirmed`);
      if (p.confirmerId === batch.officerId || p.confirmerId === batch.createdById) {
        throw new ForbiddenException('The cash must be received by someone other than the officer who collected it');
      }

      const declaredMinor = toMinor(batch.totalAmount);
      if (actualMinor > declaredMinor) throw new BadRequestException('The amount received cannot exceed the declared amount');
      const varianceMinor = declaredMinor - actualMinor;
      if (varianceMinor > 0n && (!p.explanation || p.explanation.trim().length < 10)) {
        throw new BadRequestException('A shortage needs an explanation of at least 10 characters');
      }

      const cols = await manager
        .createQueryBuilder(FieldCollection, 'c')
        .setLock('pessimistic_write')
        .where('c.remittance_id = :b AND c.tenant_id = :t AND c.status = :s', { b: batch.id, t: p.tenantId, s: 'IN_BATCH' })
        .getMany();
      if (cols.length === 0) throw new BadRequestException('This remittance has no collections');
      if (cols.reduce((s, c) => s + toMinor(c.amount), 0n) !== declaredMinor) {
        throw new BadRequestException('The collections no longer add up to the declared amount');
      }

      await this.lockUsableDrawer(manager, p.cashDrawerId, p.tenantId);

      const credits: { kind: 'FINE_INCOME' | 'FINE_PAYABLE' | 'OTHER_INCOME'; amount: number }[] = [];
      for (const c of cols) {
        let onBehalf = false;
        if (c.categoryId) onBehalf = (await this.loadCategory(manager, c.categoryId, p.tenantId)).onBehalf;
        credits.push({
          kind: c.collectionType === 'FINE' ? (onBehalf ? 'FINE_PAYABLE' : 'FINE_INCOME') : 'OTHER_INCOME',
          amount: c.amount,
        });
      }
      const accts = await this.loadAccounts(manager, p.tenantId);
      const lines = mapRemittanceLines({
        actual: fromMinor(actualMinor), declared: fromMinor(declaredMinor), credits, accounts: accts.map,
      });

      const now = new Date();
      const txn = await manager.save(manager.create(FinTransaction, {
        tenantId: p.tenantId, branchId: batch.branchId, type: FinTxnType.REMITTANCE, status: FinTxnStatus.POSTED,
        amount: Number(fromMinor(actualMinor)), cashDrawerId: p.cashDrawerId, remittanceId: batch.id,
        reference: `REMIT-${batch.id}`, idempotencyKey: `remit:${batch.id}`,
        description: `Remittance of ${cols.length} collection(s)`, reason: p.explanation ?? null,
        createdById: batch.officerId, approvedById: p.confirmerId, approvedAt: now,
        postedById: p.confirmerId, postedAt: now, txnDate: kampalaDateString(),
      }));
      await this.drawers.add(p.cashDrawerId, Number(fromMinor(actualMinor)), `Remittance #${batch.id}`, manager);
      txn.journalId = await this.postJournal(manager, txn, lines, p.confirmerId, FinTxnType.REMITTANCE);
      await manager.save(txn);

      await manager.update(FieldCollection, cols.map((c) => c.id), { status: 'REMITTED' });
      batch.status = 'COMPLETED'; batch.actualAmount = Number(fromMinor(actualMinor));
      batch.variance = Number(fromMinor(varianceMinor)); batch.explanation = p.explanation?.trim() ?? null;
      batch.receivedById = p.confirmerId; batch.cashDrawerId = p.cashDrawerId; batch.finTxnId = txn.id; batch.completedAt = now;
      await manager.save(batch);
      completedNow = true;

      await this.audit.logAction({
        action: varianceMinor > 0n ? 'REMITTANCE_CONFIRMED_WITH_SHORTAGE' : 'REMITTANCE_CONFIRMED',
        tableName: 'remittance_batches', recordId: batch.id, tenantId: p.tenantId, branchId: batch.branchId,
        user: String(p.confirmerId), reason: p.explanation,
        description: `Declared ${fromMinor(declaredMinor)}, received ${fromMinor(actualMinor)}, shortage ${fromMinor(varianceMinor)}`,
      });
      return batch;
    });
    if (completedNow && batch.variance !== null && toMinor(batch.variance) > 0n) {
      await this.notifications.notifyAdmins({
        tenantId: p.tenantId, type: 'REMITTANCE_DISCREPANCY', title: 'Remittance shortage',
        body: `Remittance #${batch.id}: declared ${fromMinor(toMinor(batch.totalAmount))}, received ${fromMinor(toMinor(batch.actualAmount ?? 0))}.`,
        linkPath: '/dashboard/financial-ops', entityType: 'remittance_batches', entityId: batch.id, excludeUserId: p.confirmerId,
      });
    }
    return batch;
  }

  async rejectRemittance(p: { tenantId: number; batchId: number; userId: number; reason: string }): Promise<RemittanceBatch> {
    if (!p.reason || p.reason.trim().length < 5) throw new BadRequestException('A reason is required');
    return this.dataSource.transaction(async (manager) => {
      const batch = await manager
        .createQueryBuilder(RemittanceBatch, 'b')
        .setLock('pessimistic_write')
        .where('b.id = :id AND b.tenant_id = :t', { id: p.batchId, t: p.tenantId })
        .getOne();
      if (!batch) throw new NotFoundException('Remittance not found');
      if (batch.status !== 'SUBMITTED') throw new BadRequestException(`A ${batch.status} remittance cannot be rejected`);
      await manager.update(FieldCollection, { remittanceId: batch.id, status: 'IN_BATCH' }, { status: 'HELD', remittanceId: null });
      batch.status = 'REJECTED'; batch.explanation = p.reason.trim();
      await manager.save(batch);
      await this.audit.logAction({
        action: 'REMITTANCE_REJECTED', tableName: 'remittance_batches', recordId: batch.id, tenantId: p.tenantId,
        user: String(p.userId), reason: p.reason,
      });
      return batch;
    });
  }

  // ═════════════════════════════════════════════════════════════════════════
  //  5. Reads
  // ═════════════════════════════════════════════════════════════════════════

  async listTransactions(tenantId: number, opts?: { status?: string; limit?: number }) {
    const qb = this.txnRepo.createQueryBuilder('t')
      .where('t.tenant_id = :tenantId', { tenantId })
      .orderBy('t.created_at', 'DESC')
      .take(Math.min(opts?.limit || 50, 200));
    if (opts?.status) qb.andWhere('t.status = :status', { status: opts.status });
    return qb.getMany();
  }

  async listDeposits(tenantId: number, clientId?: number) {
    return this.depositRepo.find({ where: clientId ? { tenantId, clientId } : { tenantId }, order: { createdAt: 'DESC' }, take: 100 });
  }

  async listCategories(tenantId: number) {
    return this.catRepo.find({ where: { tenantId, isActive: true }, order: { code: 'ASC' } });
  }

  async listFieldCollections(tenantId: number, opts: { officerId?: number; status?: string }) {
    const where: Partial<Pick<FieldCollection, 'tenantId' | 'officerId' | 'status'>> = { tenantId };
    if (opts.officerId) where.officerId = opts.officerId;
    if (opts.status) where.status = opts.status;
    return this.fieldRepo.find({ where, order: { createdAt: 'DESC' }, take: 200 });
  }

  async listRemittances(tenantId: number, status?: string) {
    return this.remitRepo.find({ where: status ? { tenantId, status } : { tenantId }, order: { createdAt: 'DESC' }, take: 200 });
  }

  // ═════════════════════════════════════════════════════════════════════════
  //  Internals
  // ═════════════════════════════════════════════════════════════════════════

  private assertBasics(tenantId: number, reference: string, idempotencyKey: string): void {
    if (!tenantId) throw new BadRequestException('Tenant context is required');
    if (!reference?.trim()) throw new BadRequestException('A reference is required');
    if (!idempotencyKey?.trim() || idempotencyKey.length > 128) {
      throw new BadRequestException('An idempotencyKey (max 128 characters) is required');
    }
  }

  private async assertClientInTenant(manager: EntityManager, clientId: number, tenantId: number): Promise<void> {
    const rows: { id: number }[] = await manager.query(`SELECT id FROM clients WHERE id = $1 AND tenant_id = $2`, [clientId, tenantId]);
    if (rows.length === 0) throw new BadRequestException('Client not found for this tenant');
  }

  private async loadCategory(manager: EntityManager, id: number, tenantId: number): Promise<FinCategory> {
    const cat = await manager.findOne(FinCategory, { where: { id, tenantId, isActive: true } });
    if (!cat) throw new BadRequestException('Category not found for this tenant');
    return cat;
  }

  private async lockTxn(manager: EntityManager, id: number, tenantId: number): Promise<FinTransaction> {
    const txn = await manager.createQueryBuilder(FinTransaction, 't')
      .setLock('pessimistic_write')
      .where('t.id = :id AND t.tenant_id = :tenantId', { id, tenantId })
      .getOne();
    if (!txn) throw new NotFoundException('Transaction not found');
    return txn;
  }

  private async lockDeposit(manager: EntityManager, id: number, tenantId: number): Promise<ClientDeposit> {
    const dep = await manager.createQueryBuilder(ClientDeposit, 'd')
      .setLock('pessimistic_write')
      .where('d.id = :id AND d.tenant_id = :tenantId', { id, tenantId })
      .getOne();
    if (!dep) throw new NotFoundException('Deposit not found');
    return dep;
  }

  private availableMinor(dep: ClientDeposit): bigint {
    return toMinor(dep.amountReceived) - toMinor(dep.amountAllocated) - toMinor(dep.amountRefunded);
  }

  private async pendingRefundTotalMinor(manager: EntityManager, depositId: number): Promise<bigint> {
    const rows: { total: string }[] = await manager.query(
      `SELECT COALESCE(SUM(amount),0)::text AS total FROM fin_transactions
        WHERE deposit_id = $1 AND type = 'REFUND' AND status = 'PENDING_APPROVAL' AND reversal_of_id IS NULL`,
      [depositId],
    );
    return toMinor(rows[0]?.total ?? '0');
  }

  /** Active accounts of the tenant, resolved by subtype (never by hardcoded id). */
  private async loadAccounts(manager: EntityManager, tenantId: number): Promise<{ rows: AccountRow[]; map: OperationAccounts }> {
    const rows: AccountRow[] = await manager.query(
      `SELECT id, type, subtype, confirmed_at FROM fin_accounts WHERE tenant_id = $1 AND is_active = true ORDER BY code`,
      [tenantId],
    );
    const bySub = (sub: string): number | undefined => rows.find((r) => r.subtype === sub)?.id;
    return {
      rows,
      map: {
        cashDrawer: bySub('CASH_DRAWER'), bank: bySub('BANK'), officerHeldCash: bySub('OFFICER_HELD_CASH'),
        clientDepositLiability: bySub('CLIENT_DEPOSIT_LIABILITY'), finesPayable: bySub('FINES_PAYABLE'),
        finesIncome: bySub('FINES_INCOME'), otherIncome: bySub('OTHER_INCOME'),
        operatingExpense: rows.find((r) => r.type === 'EXPENSE')?.id,
      },
    };
  }

  /**
   * Maker-checker journal: created in the name of the transaction's creator and approved/posted by the approver,
   * inside the caller's transaction. Refuses (and so rolls everything back) while the chart is unconfirmed (D1).
   */
  private async postJournal(manager: EntityManager, txn: FinTransaction, lines: MappedLine[], approverId: number, type: FinTxnType): Promise<number> {
    const ids = [...new Set(lines.map((l) => l.accountId))];
    const rows: { id: number; confirmed_at: Date | null }[] = await manager.query(
      `SELECT id, confirmed_at FROM fin_accounts WHERE id = ANY($1::int[]) AND tenant_id = $2`, [ids, txn.tenantId],
    );
    if (rows.length !== ids.length || rows.some((r) => !r.confirmed_at)) {
      throw new BadRequestException('The chart of accounts has not been confirmed by the accountant yet (decision D1). An admin must confirm the accounts before money movements can be posted.');
    }
    const j = await this.journals.createApprovePost({
      tenantId: txn.tenantId, branchId: txn.branchId, reference: txn.reference, type: journalTypeFor(type),
      journalDate: txn.txnDate, description: txn.description ?? `${type} ${txn.reference}`,
      idempotencyKey: `fintxn:${txn.id}`, sourceModule: 'fin_transactions', sourceId: txn.id,
      createdById: txn.createdById ?? undefined,
      lines: lines.map((l) => ({ accountId: l.accountId, debit: Number(l.debit), credit: Number(l.credit), memo: l.memo })),
    }, approverId, manager);
    return j.id;
  }

  private async moveDrawer(manager: EntityManager, drawerId: number, tenantId: number, amount: number, dir: 'in' | 'out', label: string): Promise<void> {
    await this.lockUsableDrawer(manager, drawerId, tenantId, dir === 'out' ? amount : undefined);
    if (dir === 'in') await this.drawers.add(drawerId, amount, label, manager);
    else await this.drawers.deduct(drawerId, amount, label, manager);
  }

  /** Effects of a normal (non-reversal) transaction when it is approved. */
  private async postForward(manager: EntityManager, txn: FinTransaction, approverId: number): Promise<void> {
    const amount = Number(txn.amount);
    const label = `${txn.type} ${txn.reference}`;
    let onBehalf = false;
    if (txn.categoryId) onBehalf = (await this.loadCategory(manager, txn.categoryId, txn.tenantId)).onBehalf;
    const accts = await this.loadAccounts(manager, txn.tenantId);

    switch (txn.type) {
      case FinTxnType.MONEY_IN:
      case FinTxnType.OTHER:
      case FinTxnType.FINE:
      case FinTxnType.DEPOSIT:
        if (txn.cashDrawerId) await this.moveDrawer(manager, txn.cashDrawerId, txn.tenantId, amount, 'in', label);
        if (txn.type === FinTxnType.DEPOSIT) {
          if (!txn.clientId) throw new BadRequestException('A deposit must be linked to a client');
          await manager.save(manager.create(ClientDeposit, {
            tenantId: txn.tenantId, branchId: txn.branchId, clientId: txn.clientId, finTxnId: txn.id,
            amountReceived: amount, amountAllocated: 0, amountRefunded: 0, status: DepositStatus.HELD,
            createdById: txn.createdById ?? null,
          }));
        }
        break;
      case FinTxnType.MONEY_OUT:
        if (txn.cashDrawerId) await this.moveDrawer(manager, txn.cashDrawerId, txn.tenantId, amount, 'out', label);
        break;
      case FinTxnType.REFUND: {
        if (!txn.depositId || !txn.cashDrawerId) throw new BadRequestException('A refund needs its deposit and a cash drawer');
        const dep = await this.lockDeposit(manager, txn.depositId, txn.tenantId);
        if (toMinor(amount) > this.availableMinor(dep)) {
          throw new BadRequestException(`Refund exceeds the deposit's available ${fromMinor(this.availableMinor(dep))}`);
        }
        dep.amountRefunded = Number(fromMinor(toMinor(dep.amountRefunded) + toMinor(amount)));
        dep.status = this.availableMinor(dep) === 0n && toMinor(dep.amountAllocated) === 0n ? DepositStatus.REFUNDED : this.availableMinor(dep) === 0n ? DepositStatus.FULLY_ALLOCATED : DepositStatus.PARTIALLY_REFUNDED;
        await manager.save(dep);
        await this.moveDrawer(manager, txn.cashDrawerId, txn.tenantId, amount, 'out', label);
        break;
      }
      case FinTxnType.TRANSFER:
        if (txn.fromDrawerId) await this.moveDrawer(manager, txn.fromDrawerId, txn.tenantId, amount, 'out', label);
        if (txn.toDrawerId) await this.moveDrawer(manager, txn.toDrawerId, txn.tenantId, amount, 'in', label);
        break;
      default:
        throw new BadRequestException(`${txn.type} cannot be approved through this path`);
    }

    if (this.isSameLedgerTransfer(txn)) {
      // Cash moves between two drawers inside the same control account: no ledger movement to journal.
      await manager.save(txn);
      return;
    }

    const lines = mapTransactionLines({
      type: txn.type, amount, hasDrawer: !!txn.cashDrawerId, onBehalf,
      fromAccountId: txn.fromAccountId, toAccountId: txn.toAccountId, accounts: accts.map,
    });
    txn.journalId = await this.postJournal(manager, txn, lines, approverId, txn.type);
    await manager.save(txn);
  }

  /** Effects of an approved reversal: the opposite movement, and the mirror journal of the original. */
  private async postReversal(manager: EntityManager, rev: FinTransaction, approverId: number): Promise<void> {
    const orig = await this.lockTxn(manager, rev.reversalOfId as number, rev.tenantId);
    if (orig.status !== FinTxnStatus.POSTED) throw new BadRequestException(`The original is ${orig.status}, not POSTED`);
    if (!orig.journalId && !this.isSameLedgerTransfer(orig)) throw new BadRequestException('The original has no journal');
    const amount = Number(orig.amount);
    const label = `Reversal of ${orig.type} ${orig.reference}`;

    switch (orig.type) {
      case FinTxnType.MONEY_IN:
      case FinTxnType.OTHER:
      case FinTxnType.FINE:
        if (orig.cashDrawerId) await this.moveDrawer(manager, orig.cashDrawerId, orig.tenantId, amount, 'out', label);
        break;
      case FinTxnType.DEPOSIT: {
        const [dep] = await manager.find(ClientDeposit, { where: { tenantId: orig.tenantId, finTxnId: orig.id }, lock: { mode: 'pessimistic_write' } });
        if (!dep) throw new BadRequestException('The deposit created by this transaction was not found');
        if (toMinor(dep.amountAllocated) !== 0n || toMinor(dep.amountRefunded) !== 0n) {
          throw new BadRequestException('This deposit has already been allocated or refunded and can no longer be reversed');
        }
        dep.amountRefunded = dep.amountReceived; dep.status = DepositStatus.REVERSED;
        await manager.save(dep);
        if (orig.cashDrawerId) await this.moveDrawer(manager, orig.cashDrawerId, orig.tenantId, amount, 'out', label);
        break;
      }
      case FinTxnType.MONEY_OUT:
        if (orig.cashDrawerId) await this.moveDrawer(manager, orig.cashDrawerId, orig.tenantId, amount, 'in', label);
        break;
      case FinTxnType.REFUND: {
        if (!orig.depositId) throw new BadRequestException('The refund has no deposit');
        const dep = await this.lockDeposit(manager, orig.depositId, orig.tenantId);
        dep.amountRefunded = Number(fromMinor(toMinor(dep.amountRefunded) - toMinor(amount)));
        dep.status = toMinor(dep.amountAllocated) === 0n && toMinor(dep.amountRefunded) === 0n ? DepositStatus.HELD
          : toMinor(dep.amountRefunded) > 0n ? DepositStatus.PARTIALLY_REFUNDED : DepositStatus.PARTIALLY_ALLOCATED;
        await manager.save(dep);
        if (orig.cashDrawerId) await this.moveDrawer(manager, orig.cashDrawerId, orig.tenantId, amount, 'in', label);
        break;
      }
      case FinTxnType.TRANSFER:
        if (orig.toDrawerId) await this.moveDrawer(manager, orig.toDrawerId, orig.tenantId, amount, 'out', label);
        if (orig.fromDrawerId) await this.moveDrawer(manager, orig.fromDrawerId, orig.tenantId, amount, 'in', label);
        break;
      default:
        throw new BadRequestException(`${orig.type} cannot be reversed`);
    }

    if (!orig.journalId) {
      // Drawer-to-drawer transfer: both legs sit in the same control account, so there is no journal to mirror.
      orig.status = FinTxnStatus.REVERSED; orig.reversedById = approverId; orig.reversedAt = new Date();
      await manager.save(orig);
      return;
    }

    // Mirror journal: drafted in the requester's name, approved and posted by the approver. Posting it also marks
    // the original journal REVERSED.
    const draft = await this.journals.reverse(orig.journalId, orig.tenantId, rev.createdById as number, rev.reason ?? 'Reversal', manager);
    await this.journals.approve(draft.id, orig.tenantId, approverId, manager);
    const posted = await this.journals.post(draft.id, orig.tenantId, approverId, manager);
    rev.journalId = posted.id;
    await manager.save(rev);

    orig.status = FinTxnStatus.REVERSED; orig.reversedById = approverId; orig.reversedAt = new Date();
    await manager.save(orig);
  }

  /**
   * Locks a drawer row and confirms it belongs to the tenant, is open, and (for outflows) holds the funds.
   * The drawer service's add/deduct do not check any of this, so it is checked here, in the same transaction.
   */
  private async lockUsableDrawer(manager: EntityManager, drawerId: number, tenantId: number, outflow?: number): Promise<CashDrawer> {
    const drawer = await manager.createQueryBuilder(CashDrawer, 'd')
      .setLock('pessimistic_write')
      .where('d.id = :id AND d.tenant_id = :tenantId', { id: drawerId, tenantId })
      .getOne();
    if (!drawer) throw new BadRequestException('Cash drawer not found for this tenant');
    if (String(drawer.status).toLowerCase() !== 'open') throw new BadRequestException('The cash drawer is not open');
    if (outflow !== undefined && toMinor(drawer.currentBalance) < toMinor(outflow)) {
      throw new BadRequestException(
        `Insufficient cash in the drawer: ${fromMinor(toMinor(drawer.currentBalance))} available, ${fromMinor(toMinor(outflow))} needed`,
      );
    }
    return drawer;
  }

  /** Tells the other admins that something is waiting for a second pair of eyes (best effort, after commit). */
  private async announcePending(txn: FinTransaction): Promise<void> {
    if (txn.status !== FinTxnStatus.PENDING_APPROVAL) return;
    await this.notifications.notifyAdmins({
      tenantId: txn.tenantId, type: 'APPROVAL_NEEDED',
      title: txn.reversalOfId ? 'Reversal awaiting approval' : `${txn.type} awaiting approval`,
      body: `${txn.type} ${fromMinor(toMinor(txn.amount))} ref ${txn.reference}`,
      linkPath: '/dashboard/financial-ops', entityType: 'fin_transactions', entityId: txn.id, excludeUserId: txn.createdById,
    });
  }

  /** A transfer whose two legs share one ledger account (drawer to drawer) has nothing to journal. */
  private isSameLedgerTransfer(t: FinTransaction): boolean {
    return t.type === FinTxnType.TRANSFER && !!t.fromDrawerId && !!t.toDrawerId && t.fromAccountId === t.toAccountId;
  }

  /** True for types whose approval moves money INTO a drawer or bank. Used by reports. */
  static isInflow(type: FinTxnType): boolean {
    return INFLOW_TYPES.has(type);
  }
}
