import {
  Injectable, BadRequestException, NotFoundException, ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Reservation, ReservationStatus } from './entities/reservation.entity';
import { Handover } from './entities/handover.entity';
import { Loan, LoanStatus } from '../loans/entities/loan.entity';
import { Bike, BikeStatus } from '../bikes/entities/bike.entity';
import { BikeStatusService } from '../bikes/bike-status.service';
import { AuditService } from '../audit/audit.service';
import { LoansService } from '../loans/loans.service';
import { ClientDeposit, DepositStatus } from '../financial-operations/entities/client-deposit.entity';
import { fromMinor, toMinor } from '../finance-core/money.util';
import { kampalaDateString } from '../../common/utils/kampala-time';
import { assertPaymentDateNotFuture } from '../../common/utils/payment-date';

@Injectable()
export class ReservationsService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Reservation) private readonly resRepo: Repository<Reservation>,
    @InjectRepository(Handover) private readonly handRepo: Repository<Handover>,
    @InjectRepository(Loan) private readonly loanRepo: Repository<Loan>,
    @InjectRepository(Bike) private readonly bikeRepo: Repository<Bike>,
    private readonly bikeStatus: BikeStatusService,
    private readonly audit: AuditService,
    private readonly loansService: LoansService,
  ) {}

  async create(params: {
    tenantId: number;
    branchId?: number | null;
    clientId: number;
    agreedPrice: number;
    depositRequired?: number;
    notes?: string;
    createdById?: number;
  }): Promise<Reservation> {
    const r = this.resRepo.create({
      tenantId: params.tenantId,
      branchId: params.branchId ?? null,
      clientId: params.clientId,
      agreedPrice: params.agreedPrice,
      depositRequired: params.depositRequired ?? 0,
      depositReceived: 0,
      status: ReservationStatus.ACTIVE,
      notes: params.notes ?? null,
      createdById: params.createdById ?? null,
    });
    const saved = await this.resRepo.save(r);
    await this.audit.logAction({
      action: 'RESERVATION_CREATED',
      tableName: 'reservations',
      recordId: saved.id,
      tenantId: params.tenantId,
      branchId: params.branchId,
      user: String(params.createdById ?? ''),
      description: `Client ${params.clientId} reservation`,
    });
    return saved;
  }

  async list(tenantId: number, status?: string) {
    const where: { tenantId: number; status?: string } = { tenantId };
    if (status) where.status = status;
    return this.resRepo.find({ where, order: { createdAt: 'DESC' }, take: 100 });
  }

  async getOne(id: number, tenantId: number) {
    const r = await this.resRepo.findOne({ where: { id, tenantId } });
    if (!r) throw new NotFoundException('Reservation not found');
    return r;
  }

  /**
   * Link a financing proposal: create loan in APPROVED_PENDING_DELIVERY.
   * Does NOT generate schedule rows and does NOT mark bike LOANED.
   */
  async attachFinancing(params: {
    tenantId: number;
    reservationId: number;
    loanId: number;
    userId?: number;
  }): Promise<Reservation> {
    return this.dataSource.transaction(async (manager) => {
      const res = await manager.findOne(Reservation, {
        where: { id: params.reservationId, tenantId: params.tenantId },
      });
      if (!res) throw new NotFoundException('Reservation not found');
      if (res.status === ReservationStatus.CANCELLED) {
        throw new BadRequestException('Reservation is cancelled');
      }

      const loan = await manager.findOne(Loan, {
        where: { id: params.loanId, tenantId: params.tenantId },
      });
      if (!loan) throw new NotFoundException('Loan not found');
      if (loan.clientId !== res.clientId) {
        throw new BadRequestException('The loan belongs to a different client than the reservation');
      }
      if (res.loanId && res.loanId !== loan.id) {
        throw new ConflictException('This reservation already has a different financing loan attached');
      }
      // Never repurpose a loan that is already running or finished: that would rewrite its history.
      if (loan.status !== LoanStatus.PENDING_APPROVAL && loan.status !== LoanStatus.APPROVED_PENDING_DELIVERY) {
        throw new BadRequestException(
          `Only a loan awaiting approval can be attached as pre-delivery financing (loan status is ${loan.status})`,
        );
      }

      // Force pending-delivery status; never ACTIVE here
      loan.status = LoanStatus.APPROVED_PENDING_DELIVERY;
      if (loan.status === LoanStatus.APPROVED_PENDING_DELIVERY && params.userId) {
        loan.approvedBy = params.userId;
        loan.approvedAt = new Date();
      }
      await manager.save(loan);

      res.loanId = loan.id;
      res.status = ReservationStatus.FINANCING_APPROVED;
      await manager.save(res);

      await this.audit.logAction({
        action: 'RESERVATION_FINANCING_ATTACHED',
        tableName: 'reservations',
        recordId: res.id,
        tenantId: params.tenantId,
        user: String(params.userId ?? ''),
        description: `Loan ${loan.id} set APPROVED_PENDING_DELIVERY`,
      });

      return res;
    });
  }

  /**
   * Allocate a bike to the reservation. Locks the bike row; sets RESERVED.
   */
  async allocateBike(params: {
    tenantId: number;
    reservationId: number;
    bikeId: number;
    userId?: number;
  }): Promise<Reservation> {
    return this.dataSource.transaction(async (manager) => {
      const res = await manager
        .createQueryBuilder(Reservation, 'r')
        .setLock('pessimistic_write')
        .where('r.id = :id AND r.tenant_id = :tenantId', {
          id: params.reservationId,
          tenantId: params.tenantId,
        })
        .getOne();
      if (!res) throw new NotFoundException('Reservation not found');
      if (res.status === ReservationStatus.CANCELLED) {
        throw new BadRequestException('Reservation is cancelled');
      }
      if (res.bikeId && res.bikeId !== params.bikeId) {
        throw new ConflictException('Reservation already has a different bike allocated');
      }

      const bike = await manager
        .createQueryBuilder(Bike, 'b')
        .setLock('pessimistic_write')
        .where('b.id = :id AND b.tenant_id = :tenantId', {
          id: params.bikeId,
          tenantId: params.tenantId,
        })
        .getOne();
      if (!bike) throw new NotFoundException('Bike not found');
      if (bike.status !== BikeStatus.AVAILABLE && bike.status !== BikeStatus.RESERVED) {
        throw new ConflictException(`Bike is not available (status=${bike.status})`);
      }
      // The status column can be stale, so also refuse a bike that already belongs to a live loan.
      const liveLoans = await manager.createQueryBuilder(Loan, 'l')
        .where('l.bike_id = :bikeId', { bikeId: bike.id })
        .andWhere("l.status NOT IN ('CANCELLED','COMPLETED')")
            .andWhere(`NOT EXISTS (SELECT 1 FROM recovery_cases rc WHERE rc.loan_id = l.id AND rc.status IN ('IN_CUSTODY','INSPECTED','SETTLEMENT_PREPARED','CLOSED'))`)
        .getCount();
      if (liveLoans > 0) throw new ConflictException('This bike is already attached to a live loan');

      // Another active reservation already holding this bike?
      const other = await manager
        .createQueryBuilder(Reservation, 'r')
        .where('r.bike_id = :bikeId', { bikeId: params.bikeId })
        .andWhere('r.tenant_id = :tenantId', { tenantId: params.tenantId })
        .andWhere('r.id != :id', { id: res.id })
        .andWhere('r.status NOT IN (:...done)', {
          done: [ReservationStatus.CANCELLED, ReservationStatus.HANDED_OVER],
        })
        .getOne();
      if (other) {
        throw new ConflictException(`Bike already reserved on reservation #${other.id}`);
      }

      res.bikeId = bike.id;
      res.status = ReservationStatus.BIKE_ALLOCATED;
      await manager.save(res);

      if (bike.status === BikeStatus.AVAILABLE) {
        bike.status = BikeStatus.RESERVED;
        await manager.save(bike);
      }

      return res;
    });
  }

  /**
   * Handover + activation, in one transaction. Requires: an approved pending-delivery loan for the same client, the
   * allocated bike (reserved, and on no other live loan), the contribution allocated to THIS loan, and a client
   * acknowledgement reference. On success the repayment schedule is regenerated from the handover date, the loan
   * becomes ACTIVE, the bike becomes LOANED, and one unique handover is recorded. Approval date, handover date,
   * activation date and first due date are recorded as separate facts in the audit trail.
   */
  async handoverAndActivate(params: {
    tenantId: number;
    reservationId: number;
    userId?: number;
    notes?: string;
    acknowledgement?: string;
    handoverDate?: string;
  }): Promise<{ reservation: Reservation; handover: Handover; loan: Loan; facts: Record<string, string | number | null> }> {
    if (!params.acknowledgement || params.acknowledgement.trim().length < 5) {
      throw new BadRequestException('Record the client acknowledgement (signature or approved evidence reference) before handover');
    }
    const acknowledgement = params.acknowledgement.trim();
    const handoverDay = params.handoverDate || kampalaDateString();
    assertPaymentDateNotFuture(handoverDay, 'Handover date');

    return this.dataSource.transaction(async (manager) => {
      const res = await manager
        .createQueryBuilder(Reservation, 'r')
        .setLock('pessimistic_write')
        .where('r.id = :id AND r.tenant_id = :tenantId', { id: params.reservationId, tenantId: params.tenantId })
        .getOne();
      if (!res) throw new NotFoundException('Reservation not found');
      if (!res.loanId) throw new BadRequestException('No financing loan attached');
      if (!res.bikeId) throw new BadRequestException('No bike allocated');
      if (res.status === ReservationStatus.HANDED_OVER) throw new ConflictException('Already handed over');
      if (res.status === ReservationStatus.CANCELLED) throw new BadRequestException('Reservation is cancelled');

      const loan = await manager
        .createQueryBuilder(Loan, 'l')
        .setLock('pessimistic_write')
        .where('l.id = :id AND l.tenant_id = :tenantId', { id: res.loanId, tenantId: params.tenantId })
        .getOne();
      if (!loan) throw new NotFoundException('Loan not found');
      if (loan.status !== LoanStatus.APPROVED_PENDING_DELIVERY) {
        throw new BadRequestException(
          `Loan status ${loan.status} cannot be activated via handover; financing must first be approved for delivery`,
        );
      }
      if (loan.clientId !== res.clientId) throw new BadRequestException('The loan belongs to a different client than the reservation');

      // Required contribution must be allocated to this loan (released allocations do not count).
      const [alloc]: { total: string }[] = await manager.query(
        `SELECT COALESCE(SUM(amount),0)::text AS total FROM deposit_allocations
          WHERE loan_id = $1 AND tenant_id = $2 AND released_at IS NULL`,
        [loan.id, params.tenantId],
      );
      if (toMinor(alloc.total) < toMinor(res.depositRequired)) {
        throw new BadRequestException(
          `The required contribution of ${fromMinor(toMinor(res.depositRequired))} has not been allocated to this loan (allocated ${fromMinor(toMinor(alloc.total))})`,
        );
      }

      const existingHand = await manager.findOne(Handover, { where: { loanId: loan.id } });
      if (existingHand) throw new ConflictException('Handover already exists for this loan');

      const bike = await manager
        .createQueryBuilder(Bike, 'b')
        .setLock('pessimistic_write')
        .where('b.id = :id AND b.tenant_id = :tenantId', { id: res.bikeId, tenantId: params.tenantId })
        .getOne();
      if (!bike) throw new NotFoundException('Bike not found');
      if (bike.status !== BikeStatus.RESERVED) {
        throw new ConflictException(`The allocated bike is not reserved for handover (status=${bike.status})`);
      }
      const otherLive = await manager.createQueryBuilder(Loan, 'l')
        .where('l.bike_id = :bikeId AND l.id <> :loanId', { bikeId: bike.id, loanId: loan.id })
        .andWhere("l.status NOT IN ('CANCELLED','COMPLETED')")
            .andWhere(`NOT EXISTS (SELECT 1 FROM recovery_cases rc WHERE rc.loan_id = l.id AND rc.status IN ('IN_CUSTODY','INSPECTED','SETTLEMENT_PREPARED','CLOSED'))`)
        .getCount();
      if (otherLive > 0) throw new ConflictException('This bike is already attached to another live loan');

      const approvedAt = loan.approvedAt ? new Date(loan.approvedAt).toISOString().slice(0, 10) : null;
      const sched = await this.loansService.activateForHandover(manager, loan, new Date(`${handoverDay}T00:00:00Z`));
      loan.bikeId = bike.id;
      loan.addAuditNote(
        'HANDOVER_ACTIVATION', `User ${params.userId ?? ''}`,
        `Approved ${approvedAt ?? 'n/a'}; handed over ${handoverDay}; activated ${kampalaDateString()}; first due ${sched.firstDueDate}`,
      );
      await manager.save(loan);

      bike.status = BikeStatus.LOANED;
      bike.assigned_client_id = res.clientId;
      await manager.save(bike);

      const savedHand = await manager.save(manager.create(Handover, {
        tenantId: params.tenantId, reservationId: res.id, loanId: loan.id, bikeId: bike.id,
        handedOverBy: params.userId ?? null,
        notes: `Acknowledgement: ${acknowledgement}${params.notes ? ` | ${params.notes}` : ''}`,
      }));

      res.status = ReservationStatus.HANDED_OVER;
      await manager.save(res);

      const facts = {
        approvedOn: approvedAt, handedOverOn: handoverDay, activatedOn: kampalaDateString(),
        firstDueDate: sched.firstDueDate, installments: sched.installments,
      };
      await this.audit.logAction({
        action: 'RESERVATION_HANDOVER_ACTIVATED', tableName: 'reservations', recordId: res.id,
        tenantId: params.tenantId, user: String(params.userId ?? ''),
        description: `Loan ${loan.id} activated; bike ${bike.id} LOANED; ${JSON.stringify(facts)}`,
      });
      return { reservation: res, handover: savedHand, loan, facts };
    });
  }

  /**
   * Cancel before handover. Nothing is erased: the reservation, approval and deposits stay on record. Deposit
   * allocations to the pending loan are RELEASED (the money returns to the client's deposit balance as a liability,
   * ready for an explicitly approved refund or another permitted settlement); nothing is forfeited automatically.
   * The bike is released only after the cancellation is valid, and the pending-delivery loan can never activate.
   */
  async cancel(params: {
    tenantId: number;
    reservationId: number;
    reason?: string;
    userId?: number;
  }): Promise<Reservation> {
    if (!params.reason || params.reason.trim().length < 10) {
      throw new BadRequestException('A cancellation reason of at least 10 characters is required');
    }
    const reason = params.reason.trim();
    return this.dataSource.transaction(async (manager) => {
      const res = await manager
        .createQueryBuilder(Reservation, 'r')
        .setLock('pessimistic_write')
        .where('r.id = :id AND r.tenant_id = :tenantId', { id: params.reservationId, tenantId: params.tenantId })
        .getOne();
      if (!res) throw new NotFoundException('Reservation not found');
      if (res.status === ReservationStatus.HANDED_OVER) throw new BadRequestException('Cannot cancel after handover');
      if (res.status === ReservationStatus.CANCELLED) return res;

      if (res.loanId) {
        const loan = await manager.findOne(Loan, { where: { id: res.loanId, tenantId: params.tenantId } });
        if (loan && loan.status === LoanStatus.APPROVED_PENDING_DELIVERY) {
          loan.status = LoanStatus.CANCELLED;
          await manager.save(loan);
        }
        const allocs: { id: number; deposit_id: number; amount: string }[] = await manager.query(
          `SELECT id, deposit_id, amount::text FROM deposit_allocations
            WHERE loan_id = $1 AND tenant_id = $2 AND released_at IS NULL FOR UPDATE`,
          [res.loanId, params.tenantId],
        );
        for (const a of allocs) {
          const dep = await manager.createQueryBuilder(ClientDeposit, 'd')
            .setLock('pessimistic_write')
            .where('d.id = :id AND d.tenant_id = :t', { id: a.deposit_id, t: params.tenantId })
            .getOne();
          if (!dep) continue;
          dep.amountAllocated = Number(fromMinor(toMinor(dep.amountAllocated) - toMinor(a.amount)));
          const avail = toMinor(dep.amountReceived) - toMinor(dep.amountAllocated) - toMinor(dep.amountRefunded);
          dep.status = toMinor(dep.amountAllocated) > 0n ? DepositStatus.PARTIALLY_ALLOCATED
            : toMinor(dep.amountRefunded) > 0n ? (avail === 0n ? DepositStatus.REFUNDED : DepositStatus.PARTIALLY_REFUNDED)
            : DepositStatus.HELD;
          await manager.save(dep);
          await manager.query(
            `UPDATE deposit_allocations SET released_at = now(), released_by_id = $1, release_reason = $2 WHERE id = $3`,
            [params.userId ?? null, reason, a.id],
          );
          await this.audit.logAction({
            action: 'DEPOSIT_ALLOCATION_RELEASED', tableName: 'deposit_allocations', recordId: a.id,
            tenantId: params.tenantId, user: String(params.userId ?? ''), reason,
            description: `Released ${a.amount} of deposit ${a.deposit_id} back to the client balance`,
          });
        }
      }

      // Release the bike only now that the cancellation is valid, and never if another live loan holds it.
      if (res.bikeId) {
        const bike = await manager.findOne(Bike, { where: { id: res.bikeId, tenantId: params.tenantId } });
        if (bike && bike.status === BikeStatus.RESERVED) {
          bike.status = BikeStatus.AVAILABLE;
          await manager.save(bike);
        }
      }

      res.status = ReservationStatus.CANCELLED;
      res.cancelledAt = new Date();
      res.cancelledById = params.userId ?? null;
      res.cancelReason = reason;
      await manager.save(res);
      await this.audit.logAction({
        action: 'RESERVATION_CANCELLED', tableName: 'reservations', recordId: res.id, tenantId: params.tenantId,
        user: String(params.userId ?? ''), reason,
      });
      return res;
    });
  }
}
