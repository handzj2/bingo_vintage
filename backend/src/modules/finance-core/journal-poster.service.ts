import {
  Injectable, BadRequestException, ConflictException, ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { FinJournal, FinJournalStatus, FinJournalType } from './entities/fin-journal.entity';
import { FinJournalLine } from './entities/fin-journal-line.entity';
import { FinAccount } from './entities/fin-account.entity';
import { AuditService } from '../audit/audit.service';
import { fromMinor, toMinor } from './money.util';
import { validateJournalLines } from './journal-validation';
import { kampalaDateString } from '../../common/utils/kampala-time';

export interface JournalLineInput {
  accountId: number;
  debit?: number;
  credit?: number;
  memo?: string;
}

export interface CreateJournalInput {
  tenantId: number;
  branchId?: number | null;
  reference: string;
  type: FinJournalType;
  journalDate: string;
  description?: string;
  idempotencyKey: string;
  sourceModule?: string;
  sourceId?: number;
  createdById?: number;
  reason?: string;
  lines: JournalLineInput[];
}

/**
 * Controlled journal poster.
 * - Enforces balanced debit = credit
 * - Enforces idempotency per tenant
 * - Never posts unbalanced or partial journals
 * - Does not auto-post existing ledger_entries; that mapping is explicit and later
 */
@Injectable()
export class JournalPosterService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(FinJournal)
    private readonly journalRepo: Repository<FinJournal>,
    @InjectRepository(FinJournalLine)
    private readonly lineRepo: Repository<FinJournalLine>,
    @InjectRepository(FinAccount)
    private readonly accountRepo: Repository<FinAccount>,
    private readonly auditService: AuditService,
  ) {}

  /** Runs inside the caller's transaction when one is given, otherwise opens its own. */
  private run<T>(outer: EntityManager | undefined, fn: (m: EntityManager) => Promise<T>): Promise<T> {
    return outer ? fn(outer) : this.dataSource.transaction(fn);
  }

  /**
   * Creates, approves and posts a journal in the caller's transaction. The maker (journal.createdById)
   * and the checker (approverId) must be different users.
   */
  async createApprovePost(input: CreateJournalInput, approverId: number, outer: EntityManager): Promise<FinJournal> {
    const draft = await this.createDraft(input, outer);
    if (draft.status === FinJournalStatus.POSTED) return draft;
    await this.approve(draft.id, input.tenantId, approverId, outer);
    return this.post(draft.id, input.tenantId, approverId, outer);
  }

  async createDraft(input: CreateJournalInput, outer?: EntityManager): Promise<FinJournal> {
    // Exact (integer minor unit) validation: 2+ lines, one side per line, balanced, total > 0.
    validateJournalLines(input.lines as any);

    // Idempotency check
    const existing = await this.journalRepo.findOne({
      where: { tenantId: input.tenantId, idempotencyKey: input.idempotencyKey },
      relations: ['lines'],
    });
    if (existing) {
      return existing;
    }

    // Validate accounts belong to tenant and are active
    const accountIds = [...new Set(input.lines.map((l) => l.accountId))];
    const accounts = await this.accountRepo
      .createQueryBuilder('a')
      .where('a.id IN (:...ids)', { ids: accountIds })
      .andWhere('a.tenant_id = :tenantId', { tenantId: input.tenantId })
      .andWhere('a.is_active = true')
      .getMany();

    if (accounts.length !== accountIds.length) {
      throw new BadRequestException('One or more accounts are invalid, inactive, or outside tenant scope');
    }

    return this.run(outer, async (manager) => {
      const journal = manager.create(FinJournal, {
        tenantId: input.tenantId,
        branchId: input.branchId ?? null,
        reference: input.reference,
        type: input.type,
        journalDate: input.journalDate,
        status: FinJournalStatus.DRAFT,
        description: input.description ?? null,
        idempotencyKey: input.idempotencyKey,
        sourceModule: input.sourceModule ?? null,
        sourceId: input.sourceId ?? null,
        createdById: input.createdById ?? null,
        reason: input.reason ?? null,
      });
      const saved = await manager.save(journal);

      const lines = input.lines.map((l, idx) =>
        manager.create(FinJournalLine, {
          journalId: saved.id,
          accountId: l.accountId,
          debit: Number(l.debit || 0),
          credit: Number(l.credit || 0),
          memo: l.memo ?? null,
          lineOrder: idx,
        }),
      );
      await manager.save(lines);

      return manager.findOneOrFail(FinJournal, {
        where: { id: saved.id },
        relations: ['lines'],
      });
    });
  }

  /** Approve a DRAFT journal. The approver must differ from the creator (owner decision D4). */
  async approve(journalId: number, tenantId: number, approverId: number, outer?: EntityManager): Promise<FinJournal> {
    return this.run(outer, async (manager) => {
      const journal = await manager
        .createQueryBuilder(FinJournal, 'j')
        .setLock('pessimistic_write')
        .where('j.id = :id AND j.tenant_id = :tenantId', { id: journalId, tenantId })
        .getOne();
      if (!journal) throw new BadRequestException('Journal not found');
      if (journal.status === FinJournalStatus.APPROVED) return journal;
      if (journal.status !== FinJournalStatus.DRAFT && journal.status !== FinJournalStatus.PENDING_APPROVAL) {
        throw new BadRequestException(`A ${journal.status} journal cannot be approved`);
      }
      if (journal.createdById && journal.createdById === approverId) {
        throw new ForbiddenException('A journal cannot be approved by the user who created it');
      }
      journal.status = FinJournalStatus.APPROVED;
      journal.approvedById = approverId;
      journal.approvedAt = new Date();
      return manager.save(journal);
    });
  }

  /**
   * Post an APPROVED journal. Balance is re-verified from the stored lines and account balances move by exact
   * decimal amounts inside the same transaction. A journal that was never approved by a second user cannot be posted.
   */
  async post(journalId: number, tenantId: number, postedById: number, outer?: EntityManager): Promise<FinJournal> {
    return this.run(outer, async (manager) => {
      const journal = await manager
        .createQueryBuilder(FinJournal, 'j')
        .setLock('pessimistic_write')
        .where('j.id = :id AND j.tenant_id = :tenantId', { id: journalId, tenantId })
        .getOne();

      if (!journal) throw new BadRequestException('Journal not found');
      if (journal.status === FinJournalStatus.POSTED) return journal;
      if (journal.status !== FinJournalStatus.APPROVED) {
        throw new BadRequestException(`Only an APPROVED journal can be posted (status is ${journal.status})`);
      }
      if (!journal.approvedById || journal.approvedById === journal.createdById) {
        throw new ForbiddenException('The journal needs approval by a second user before it can be posted');
      }

      const lines = await manager.find(FinJournalLine, { where: { journalId } });
      const checked = validateJournalLines(
        lines.map((l) => ({ accountId: l.accountId, debit: String(l.debit), credit: String(l.credit) })),
      );

      // Accounts must still be active and in this tenant at the moment of posting.
      const ids = [...new Set(lines.map((l) => l.accountId))];
      const accts = await manager
        .createQueryBuilder(FinAccount, 'a')
        .where('a.id IN (:...ids) AND a.tenant_id = :tenantId AND a.is_active = true', { ids, tenantId })
        .getCount();
      if (accts !== ids.length) throw new BadRequestException('One or more accounts are inactive or outside this tenant');
      const unconfirmed = await manager
        .createQueryBuilder(FinAccount, 'a')
        .where('a.id IN (:...ids) AND a.tenant_id = :tenantId AND a.confirmed_at IS NULL', { ids, tenantId })
        .getCount();
      if (unconfirmed > 0) {
        throw new BadRequestException('The chart of accounts has not been confirmed by the accountant yet (decision D1). Confirm the accounts first.');
      }

      for (const l of checked.lines) {
        const delta = l.debitMinor - l.creditMinor; // exact, in minor units
        if (delta !== 0n) {
          await manager.query(
            `UPDATE fin_accounts SET current_balance = current_balance + $1::numeric, updated_at = now() WHERE id = $2 AND tenant_id = $3`,
            [fromMinor(delta), l.accountId, tenantId],
          );
        }
      }

      journal.status = FinJournalStatus.POSTED;
      journal.postedById = postedById;
      journal.postedAt = new Date();
      await manager.save(journal);

      if (journal.reversalOfId) {
        await manager.query(
          `UPDATE fin_journals SET status = 'REVERSED', reversed_by_id = $1, reversed_at = now(), updated_at = now()
            WHERE id = $2 AND tenant_id = $3 AND status = 'POSTED'`,
          [postedById, journal.reversalOfId, tenantId],
        );
      }

      await this.auditService.logAction({
        action: 'FIN_JOURNAL_POSTED', tableName: 'fin_journals', recordId: journal.id, tenantId,
        branchId: journal.branchId, user: String(postedById), description: `${journal.reference} total ${checked.total}`,
      });
      return journal;
    });
  }

  /** Accountant sign-off on one or all accounts of the tenant (D1). Idempotent. */
  async confirmAccounts(tenantId: number, userId: number, accountIds?: number[]): Promise<{ confirmed: number }> {
    const qb = this.accountRepo
      .createQueryBuilder()
      .update(FinAccount)
      .set({ confirmedAt: () => 'now()', confirmedById: userId })
      .where('tenant_id = :tenantId AND is_active = true AND confirmed_at IS NULL', { tenantId });
    if (accountIds && accountIds.length) qb.andWhere('id IN (:...ids)', { ids: accountIds });
    const res = await qb.execute();
    await this.auditService.logAction({
      action: 'FIN_ACCOUNTS_CONFIRMED', tableName: 'fin_accounts', tenantId, user: String(userId),
      description: `Confirmed ${res.affected ?? 0} account(s)`,
    });
    return { confirmed: res.affected ?? 0 };
  }

  /**
   * Start the reversal of a POSTED journal: creates the mirror-image DRAFT (debits and credits swapped).
   * The reversal then follows the normal approve (second user) -> post path; balances move only when it
   * is posted, and the original is marked REVERSED at that moment. Nothing is edited or deleted.
   */
  async reverse(journalId: number, tenantId: number, userId: number, reason: string, outer?: EntityManager): Promise<FinJournal> {
    if (!reason || reason.trim().length < 10) {
      throw new BadRequestException('A reversal needs a reason of at least 10 characters');
    }
    return this.run(outer, async (manager) => {
      const original = await manager
        .createQueryBuilder(FinJournal, 'j')
        .setLock('pessimistic_write')
        .where('j.id = :id AND j.tenant_id = :tenantId', { id: journalId, tenantId })
        .getOne();
      if (!original) throw new BadRequestException('Journal not found');
      if (original.status !== FinJournalStatus.POSTED) {
        throw new BadRequestException(`Only a POSTED journal can be reversed (status is ${original.status})`);
      }
      const existing = await manager.findOne(FinJournal, { where: { tenantId, reversalOfId: original.id } });
      if (existing) return existing; // already being reversed (idempotent)

      const lines = await manager.find(FinJournalLine, { where: { journalId } });
      const rev = await manager.save(manager.create(FinJournal, {
        tenantId, branchId: original.branchId, reference: `REV-${original.reference}`.slice(0, 64),
        type: FinJournalType.OTHER, journalDate: kampalaDateString(), status: FinJournalStatus.DRAFT,
        description: `Reversal of ${original.reference}: ${reason}`, idempotencyKey: `reverse:${original.id}`,
        sourceModule: original.sourceModule, sourceId: original.sourceId,
        createdById: userId, reversalOfId: original.id, reason,
      }));
      await manager.save(lines.map((l, idx) => manager.create(FinJournalLine, {
        journalId: rev.id, accountId: l.accountId, debit: l.credit, credit: l.debit,
        memo: `Reversal of line ${l.id}`, lineOrder: idx,
      })));
      await this.auditService.logAction({
        action: 'FIN_JOURNAL_REVERSAL_STARTED', tableName: 'fin_journals', recordId: rev.id, tenantId,
        user: String(userId), description: `Reversal of journal ${original.id}: ${reason}`,
      });
      return manager.findOneOrFail(FinJournal, { where: { id: rev.id }, relations: ['lines'] });
    });
  }
}
