import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  ManyToOne,
  JoinColumn,
  OneToMany,
} from 'typeorm';
import { ColumnNumericTransformer } from '../../../common/utils/numeric.transformer';
import { Tenant } from '../../tenants/entities/tenant.entity';

export type SubscriptionFrequency =
  | 'MONTHLY'
  | 'QUARTERLY'
  | 'SEMI_ANNUAL'
  | 'ANNUAL'
  | 'CUSTOM';

export type SubscriptionStatus =
  | 'DRAFT'
  | 'PENDING_ACTIVATION'
  | 'ACTIVE'
  | 'PAYMENT_DUE'
  | 'OVERDUE'
  | 'SUSPENDED'
  | 'CANCELLED'
  | 'EXPIRED';

@Entity('organisation_subscriptions')
@Index(['tenantId'])
@Index(['status'])
@Index(['nextDueAt'])
export class OrganisationSubscription {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ name: 'tenant_id', type: 'integer' })
  tenantId: number;

  @ManyToOne(() => Tenant, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'tenant_id' })
  tenant: Tenant;

  @Column({
    type: 'decimal',
    precision: 18,
    scale: 2,
    transformer: new ColumnNumericTransformer(),
  })
  amount: number;

  @Column({ length: 8, default: 'UGX' })
  currency: string;

  @Column({ type: 'varchar', length: 20 })
  frequency: SubscriptionFrequency;

  /** Only used when frequency = CUSTOM */
  @Column({ name: 'custom_period_days', type: 'integer', nullable: true })
  customPeriodDays: number | null;

  @Column({ name: 'start_date', type: 'date' })
  startDate: string;

  @Column({ name: 'first_due_date', type: 'date' })
  firstDueDate: string;

  /** Day of month (1–31) for recurring due dates. Clamped to month length. */
  @Column({ name: 'recurring_due_day', type: 'smallint' })
  recurringDueDay: number;

  @Column({ name: 'grace_period_days', type: 'integer', default: 0 })
  gracePeriodDays: number;

  /**
   * Days relative to due date when reminders should fire.
   * Positive = before, 0 = on due date, negative = after.
   * Example: [7, 3, 1, 0, -1]
   */
  @Column({ name: 'reminder_offsets', type: 'jsonb', default: () => "'[7,3,1,0]'" })
  reminderOffsets: number[];

  @Column({ name: 'payment_methods', type: 'jsonb', default: () => "'[]'" })
  paymentMethods: string[];

  @Column({ name: 'agreement_ref', type: 'varchar', length: 128, nullable: true })
  agreementRef: string | null;

  @Column({ type: 'text', nullable: true })
  notes: string | null;

  @Column({ type: 'varchar', length: 32, default: 'DRAFT' })
  status: SubscriptionStatus;

  /** Last date the subscription is fully paid through (inclusive). */
  @Column({ name: 'paid_through_date', type: 'date', nullable: true })
  paidThroughDate: string | null;

  /** Authoritative next payment deadline (end-of-day Kampala semantics applied in service). */
  @Column({ name: 'next_due_at', type: 'timestamptz', nullable: true })
  nextDueAt: Date | null;

  @Column({
    name: 'outstanding_balance',
    type: 'decimal',
    precision: 18,
    scale: 2,
    default: 0,
    transformer: new ColumnNumericTransformer(),
  })
  outstandingBalance: number;

  /** Unallocated overpayments held as credit. */
  @Column({
    name: 'unapplied_credit',
    type: 'decimal',
    precision: 18,
    scale: 2,
    default: 0,
    transformer: new ColumnNumericTransformer(),
  })
  unappliedCredit: number;

  @Column({ length: 64, default: 'Africa/Kampala' })
  timezone: string;

  @Column({ name: 'created_by', type: 'integer', nullable: true })
  createdBy: number | null;

  @Column({ name: 'updated_by', type: 'integer', nullable: true })
  updatedBy: number | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
