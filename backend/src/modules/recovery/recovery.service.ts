import {
  Injectable, BadRequestException, NotFoundException, ConflictException, ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { RecoveryCase, RecoveryCaseStatus } from './entities/recovery-case.entity';
import { RecoveryInspection } from './entities/recovery-inspection.entity';
import { RecoverySettlement } from './entities/recovery-settlement.entity';
import { Loan, LoanStatus } from '../loans/entities/loan.entity';
import { Bike, BikeStatus } from '../bikes/entities/bike.entity';
import { BikeStatusService } from '../bikes/bike-status.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { fromMinor, toMinor } from '../finance-core/money.util';

interface LoanFigures { balance: number; penalties: number; arrears: number }

/**
 * Motorcycle recovery (spec §6). Strict lifecycle:
 *   OPEN -> AUTHORISED -> IN_CUSTODY -> INSPECTED -> SETTLEMENT_PREPARED -> CLOSED   (OPEN/AUTHORISED may be CANCELLED)
 * Decisions honoured: D7 record and report only (no write-off, no valuation offset, no loan change);
 * D8 both the frozen-at-opening figures and the accrued-to-now figures are shown; authorisation is by someone other
 * than the person who opened the case. The bike moves only through BikeStatusService, so every move is in the
 * bike's status history, and in the same transaction as the case change.
 */
@Injectable()
export class RecoveryService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(RecoveryCase) private readonly caseRepo: Repository<RecoveryCase>,
    @InjectRepository(RecoveryInspection) private readonly inspRepo: Repository<RecoveryInspection>,
    @InjectRepository(RecoverySettlement) private readonly settRepo: Repository<RecoverySettlement>,
    private readonly bikeStatus: BikeStatusService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Authoritative figures for a loan: balance from the loan, penalties from the ledger, arrears from the live schedule. */
  private async loanFigures(manager: EntityManager, loanId: number, tenantId: number): Promise<LoanFigures> {
    const [loan]: { balance: string }[] = await manager.query(
      `SELECT COALESCE(balance,0)::text AS balance FROM loans WHERE id = $1 AND tenant_id = $2`, [loanId, tenantId],
    );
    if (!loan) throw new NotFoundException('Loan not found');
    const [pen]: { net: string }[] = await manager.query(
      `SELECT (COALESCE(SUM(CASE WHEN transaction_type = 'PENALTY_CHARGE' THEN debit ELSE 0 END),0)
             - COALESCE(SUM(CASE WHEN transaction_type = 'PENALTY_REVERSAL' THEN credit ELSE 0 END),0))::text AS net
         FROM ledger_entries WHERE loan_id = $1`, [loanId],
    );
    const [arr]: { total: string }[] = await manager.query(
      `SELECT COALESCE(SUM(amount_due - amount_paid),0)::text AS total FROM loan_schedules
        WHERE loan_id = $1 AND COALESCE(is_active,true) = true AND due_date < CURRENT_DATE AND status <> 'PAID'`, [loanId],
    );
    return { balance: Number(loan.balance), penalties: Number(pen?.net ?? 0), arrears: Number(arr?.total ?? 0) };
  }

  private async lockCase(manager: EntityManager, id: number, tenantId: number): Promise<RecoveryCase> {
    const c = await manager.createQueryBuilder(RecoveryCase, 'c')
      .setLock('pessimistic_write')
      .where('c.id = :id AND c.tenant_id = :tenantId', { id, tenantId })
      .getOne();
    if (!c) throw new NotFoundException('Recovery case not found');
    return c;
  }

  private requireStatus(c: RecoveryCase, allowed: RecoveryCaseStatus[], action: string): void {
    if (!allowed.includes(c.status as RecoveryCaseStatus)) {
      throw new BadRequestException(`Cannot ${action} a case that is ${c.status} (needs ${allowed.join(' or ')})`);
    }
  }

  async openCase(params: {
    tenantId: number; branchId?: number | null; loanId: number; caseType?: string; notes?: string; openedById?: number;
  }): Promise<RecoveryCase> {
    const opened = await this.dataSource.transaction(async (manager) => {
      const loan = await manager.createQueryBuilder(Loan, 'l')
        .setLock('pessimistic_write')
        .where('l.id = :id AND l.tenant_id = :t', { id: params.loanId, t: params.tenantId })
        .getOne();
      if (!loan) throw new NotFoundException('Loan not found');
      if (![LoanStatus.ACTIVE, LoanStatus.DELINQUENT, LoanStatus.DEFAULTED].includes(loan.status)) {
        throw new BadRequestException(`Recovery can only be opened on a running loan (loan status is ${loan.status})`);
      }
      if (!loan.bikeId) throw new BadRequestException('This loan has no motorcycle attached, so there is nothing to recover');

      const live = await manager.createQueryBuilder(RecoveryCase, 'c')
        .where('c.tenant_id = :t AND c.loan_id = :l', { t: params.tenantId, l: loan.id })
        .andWhere('c.status NOT IN (:...done)', { done: [RecoveryCaseStatus.CLOSED, RecoveryCaseStatus.CANCELLED] })
        .getOne();
      if (live) throw new ConflictException(`Active recovery case #${live.id} already exists for this loan`);

      const f = await this.loanFigures(manager, loan.id, params.tenantId);
      const saved = await manager.save(manager.create(RecoveryCase, {
        tenantId: params.tenantId, branchId: params.branchId ?? null, loanId: loan.id, clientId: loan.clientId,
        bikeId: loan.bikeId, status: RecoveryCaseStatus.OPEN, caseType: params.caseType || 'REPOSSESSION',
        notes: params.notes ?? null, openedById: params.openedById ?? null,
        balanceAtOpen: f.balance, penaltiesAtOpen: f.penalties, arrearsAtOpen: f.arrears,
      }));
      await this.audit.logAction({
        action: 'RECOVERY_CASE_OPENED', tableName: 'recovery_cases', recordId: saved.id, tenantId: params.tenantId,
        branchId: params.branchId, user: String(params.openedById ?? ''),
        description: `Loan ${loan.id}; balance ${fromMinor(toMinor(f.balance))} frozen at opening`,
      });
      return saved;
    });
    await this.notifications.notifyAdmins({
      tenantId: params.tenantId, type: 'RECOVERY_AWAITING_AUTHORISATION', title: 'Recovery case awaiting authorisation',
      body: `Recovery case #${opened.id} on loan ${opened.loanId}`, linkPath: '/dashboard/recovery',
      entityType: 'recovery_cases', entityId: opened.id, excludeUserId: params.openedById,
    });
    return opened;
  }

  /** Authorisation by a different person from the one who opened the case. */
  async authorise(params: { tenantId: number; caseId: number; notes?: string; userId?: number }): Promise<RecoveryCase> {
    return this.dataSource.transaction(async (manager) => {
      const c = await this.lockCase(manager, params.caseId, params.tenantId);
      this.requireStatus(c, [RecoveryCaseStatus.OPEN], 'authorise');
      if (!params.userId) throw new BadRequestException('Authoriser is required');
      if (c.openedById && c.openedById === params.userId) {
        throw new ForbiddenException('A recovery case cannot be authorised by the person who opened it');
      }
      c.status = RecoveryCaseStatus.AUTHORISED;
      c.authorisedById = params.userId; c.authorisedAt = new Date(); c.authorisationNotes = params.notes ?? null;
      await manager.save(c);
      if (c.bikeId) {
        await this.bikeStatus.transition({
          bikeId: c.bikeId, tenantId: params.tenantId, toStatus: BikeStatus.RECOVERY_PENDING, changedById: params.userId,
          reason: 'Recovery authorised', referenceType: 'recovery_case', referenceId: c.id,
        }, manager);
      }
      await this.audit.logAction({
        action: 'RECOVERY_AUTHORISED', tableName: 'recovery_cases', recordId: c.id, tenantId: params.tenantId,
        user: String(params.userId), reason: params.notes,
      });
      return c;
    });
  }

  async cancelCase(params: { tenantId: number; caseId: number; reason: string; userId?: number }): Promise<RecoveryCase> {
    if (!params.reason || params.reason.trim().length < 10) throw new BadRequestException('A reason of at least 10 characters is required');
    return this.dataSource.transaction(async (manager) => {
      const c = await this.lockCase(manager, params.caseId, params.tenantId);
      this.requireStatus(c, [RecoveryCaseStatus.OPEN, RecoveryCaseStatus.AUTHORISED], 'cancel');
      if (c.status === RecoveryCaseStatus.AUTHORISED && c.bikeId) {
        await this.bikeStatus.transition({
          bikeId: c.bikeId, tenantId: params.tenantId, toStatus: BikeStatus.LOANED, changedById: params.userId,
          reason: `Recovery cancelled: ${params.reason.trim()}`, referenceType: 'recovery_case', referenceId: c.id,
        }, manager);
      }
      c.status = RecoveryCaseStatus.CANCELLED; c.closedAt = new Date(); c.closedById = params.userId ?? null;
      c.closeReason = params.reason.trim();
      await manager.save(c);
      await this.audit.logAction({
        action: 'RECOVERY_CANCELLED', tableName: 'recovery_cases', recordId: c.id, tenantId: params.tenantId,
        user: String(params.userId ?? ''), reason: params.reason,
      });
      return c;
    });
  }

  /** Only an AUTHORISED case can take custody: custody can never skip authorisation. */
  async takeCustody(params: { tenantId: number; caseId: number; userId?: number }): Promise<RecoveryCase> {
    return this.dataSource.transaction(async (manager) => {
      const c = await this.lockCase(manager, params.caseId, params.tenantId);
      this.requireStatus(c, [RecoveryCaseStatus.AUTHORISED], 'take custody of');
      c.status = RecoveryCaseStatus.IN_CUSTODY; c.custodyAt = new Date(); c.custodyById = params.userId ?? null;
      await manager.save(c);
      if (c.bikeId) {
        await this.bikeStatus.transition({
          bikeId: c.bikeId, tenantId: params.tenantId, toStatus: BikeStatus.RECOVERED, changedById: params.userId,
          reason: 'Motorcycle taken into custody', referenceType: 'recovery_case', referenceId: c.id,
        }, manager);
        // The client no longer holds the motorcycle.
        await manager.update(Bike, { id: c.bikeId, tenantId: params.tenantId }, { assigned_client_id: null as unknown as number });
      }
      await this.audit.logAction({
        action: 'RECOVERY_CUSTODY_TAKEN', tableName: 'recovery_cases', recordId: c.id, tenantId: params.tenantId,
        user: String(params.userId ?? ''),
      });
      return c;
    });
  }

  async recordInspection(params: {
    tenantId: number; caseId: number; conditionNotes?: string; estimatedValue?: number; odometer?: number;
    photosCount?: number; userId?: number;
  }): Promise<RecoveryInspection> {
    if (!params.conditionNotes || params.conditionNotes.trim().length < 5) {
      throw new BadRequestException('Condition notes are required for an inspection');
    }
    const conditionNotes = params.conditionNotes.trim();
    const value = params.estimatedValue === undefined ? null : Number(fromMinor(toMinor(params.estimatedValue, 'Estimated value')));
    if (value !== null && value < 0) throw new BadRequestException('Estimated value cannot be negative');
    if (params.odometer !== undefined && (!Number.isInteger(params.odometer) || params.odometer < 0)) {
      throw new BadRequestException('Odometer must be a whole number');
    }

    return this.dataSource.transaction(async (manager) => {
      const c = await this.lockCase(manager, params.caseId, params.tenantId);
      this.requireStatus(c, [RecoveryCaseStatus.IN_CUSTODY, RecoveryCaseStatus.INSPECTED], 'inspect');
      const saved = await manager.save(manager.create(RecoveryInspection, {
        tenantId: params.tenantId, recoveryCaseId: c.id, inspectedById: params.userId ?? null,
        conditionNotes, estimatedValue: value, odometer: params.odometer ?? null,
        photosCount: params.photosCount ?? 0,
      }));
      if (c.status === RecoveryCaseStatus.IN_CUSTODY && c.bikeId) {
        await this.bikeStatus.transition({
          bikeId: c.bikeId, tenantId: params.tenantId, toStatus: BikeStatus.UNDER_INSPECTION, changedById: params.userId,
          reason: 'Inspection recorded', referenceType: 'recovery_case', referenceId: c.id,
        }, manager);
      }
      c.status = RecoveryCaseStatus.INSPECTED;
      await manager.save(c);
      await this.audit.logAction({
        action: 'RECOVERY_INSPECTED', tableName: 'recovery_inspections', recordId: saved.id, tenantId: params.tenantId,
        user: String(params.userId ?? ''), description: `Case ${c.id}`,
      });
      return saved;
    });
  }

  /**
   * Settlement statement (D7/D8): a REPORT. It snapshots the figures and posts nothing: no write-off, no offset against
   * the motorcycle's value, no change to the loan. Frozen-at-opening and accrued-to-now are both stored.
   * `total_outstanding` is the loan's own authoritative balance; penalties are reported separately because it is not
   * confirmed whether the balance already includes them, so the accountant must confirm before anything is posted.
   */
  async prepareSettlement(params: {
    tenantId: number; caseId: number; bikeEstimatedValue?: number; notes?: string; userId?: number;
  }): Promise<RecoverySettlement> {
    const value = params.bikeEstimatedValue === undefined ? null : Number(fromMinor(toMinor(params.bikeEstimatedValue, 'Estimated value')));
    return this.dataSource.transaction(async (manager) => {
      const c = await this.lockCase(manager, params.caseId, params.tenantId);
      this.requireStatus(c, [RecoveryCaseStatus.INSPECTED, RecoveryCaseStatus.SETTLEMENT_PREPARED], 'prepare a settlement for');
      const now = await this.loanFigures(manager, c.loanId, params.tenantId);
      const frozenBalance = c.balanceAtOpen ?? now.balance;
      const frozenPenalties = c.penaltiesAtOpen ?? now.penalties;

      const sett = await manager.save(manager.create(RecoverySettlement, {
        tenantId: params.tenantId, recoveryCaseId: c.id, loanId: c.loanId,
        principalOutstanding: now.balance, accruedInterest: 0, accruedPenalties: now.penalties,
        totalOutstanding: now.balance,
        frozenInterest: 0, frozenPenalties, frozenTotal: frozenBalance,
        bikeEstimatedValue: value, offsetApplied: 0, writeOffAmount: 0, status: 'DRAFT',
        notes: params.notes ??
          'Report only. No write-off or valuation offset applied and the loan is unchanged. principal_outstanding holds the loan balance (flat-rate loans carry interest inside the scheduled instalments, so no separate accrued interest is computed). The accountant must confirm before any posting.',
        preparedById: params.userId ?? null, preparedAt: new Date(),
      }));
      c.status = RecoveryCaseStatus.SETTLEMENT_PREPARED;
      await manager.save(c);
      await this.audit.logAction({
        action: 'RECOVERY_SETTLEMENT_PREPARED', tableName: 'recovery_settlements', recordId: sett.id, tenantId: params.tenantId,
        user: String(params.userId ?? ''),
        description: `Loan ${c.loanId}: balance now ${fromMinor(toMinor(now.balance))}, frozen ${fromMinor(toMinor(frozenBalance))}; nothing posted`,
      });
      return sett;
    });
  }

  /** Close the case. A settlement statement must exist; the bike becomes RECOVERY_CLEARED (not yet for sale). */
  async closeCase(params: { tenantId: number; caseId: number; reason?: string; userId?: number }): Promise<RecoveryCase> {
    if (!params.reason || params.reason.trim().length < 10) throw new BadRequestException('A closing reason of at least 10 characters is required');
    const closeReason = params.reason.trim();
    return this.dataSource.transaction(async (manager) => {
      const c = await this.lockCase(manager, params.caseId, params.tenantId);
      this.requireStatus(c, [RecoveryCaseStatus.SETTLEMENT_PREPARED], 'close');
      if (c.bikeId) {
        await this.bikeStatus.transition({
          bikeId: c.bikeId, tenantId: params.tenantId, toStatus: BikeStatus.RECOVERY_CLEARED, changedById: params.userId,
          reason: 'Recovery case closed', referenceType: 'recovery_case', referenceId: c.id,
        }, manager);
      }
      c.status = RecoveryCaseStatus.CLOSED; c.closedAt = new Date(); c.closedById = params.userId ?? null;
      c.closeReason = closeReason;
      await manager.save(c);
      await this.audit.logAction({
        action: 'RECOVERY_CLOSED', tableName: 'recovery_cases', recordId: c.id, tenantId: params.tenantId,
        user: String(params.userId ?? ''), reason: params.reason,
      });
      return c;
    });
  }

  /**
   * Reassignment (spec §6): a closed case's motorcycle returns to AVAILABLE stock, from where it can only be reissued
   * through the normal reservation flow. The old loan keeps its bike link for history; the live-loan guards ignore a
   * loan whose motorcycle is in custody or released.
   */
  async releaseToStock(params: { tenantId: number; caseId: number; userId?: number; reason?: string }): Promise<RecoveryCase> {
    return this.dataSource.transaction(async (manager) => {
      const c = await this.lockCase(manager, params.caseId, params.tenantId);
      this.requireStatus(c, [RecoveryCaseStatus.CLOSED], 'release a motorcycle from');
      if (c.releasedToStockAt) throw new ConflictException('The motorcycle was already released to stock');
      if (!c.bikeId) throw new BadRequestException('The case has no motorcycle');
      await this.bikeStatus.transition({
        bikeId: c.bikeId, tenantId: params.tenantId, toStatus: BikeStatus.AVAILABLE, changedById: params.userId,
        reason: params.reason ?? 'Released to stock after recovery', referenceType: 'recovery_case', referenceId: c.id,
      }, manager);
      c.releasedToStockAt = new Date(); c.releasedToStockById = params.userId ?? null;
      await manager.save(c);
      await this.audit.logAction({
        action: 'RECOVERY_BIKE_RELEASED_TO_STOCK', tableName: 'recovery_cases', recordId: c.id, tenantId: params.tenantId,
        user: String(params.userId ?? ''), reason: params.reason,
      });
      return c;
    });
  }

  async list(tenantId: number, status?: string) {
    const where: { tenantId: number; status?: string } = { tenantId };
    if (status) where.status = status;
    return this.caseRepo.find({ where, order: { createdAt: 'DESC' }, take: 100 });
  }

  async getCase(id: number, tenantId: number) {
    const c = await this.caseRepo.findOne({ where: { id, tenantId } });
    if (!c) throw new NotFoundException('Recovery case not found');
    const inspections = await this.inspRepo.find({ where: { recoveryCaseId: id, tenantId }, order: { createdAt: 'DESC' } });
    const settlements = await this.settRepo.find({ where: { recoveryCaseId: id, tenantId }, order: { createdAt: 'DESC' } });
    return { case: c, inspections, settlements };
  }
}
