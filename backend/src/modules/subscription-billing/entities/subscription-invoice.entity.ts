import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  ManyToOne,
  JoinColumn,
  Unique,
} from 'typeorm';
import { ColumnNumericTransformer } from '../../../common/utils/numeric.transformer';
import { OrganisationSubscription } from './organisation-subscription.entity';

export type InvoiceStatus =
  | 'DRAFT'
  | 'ISSUED'
  | 'PARTIALLY_PAID'
  | 'PAID'
  | 'OVERDUE'
  | 'VOID'
  | 'REVERSED';

@Entity('subscription_invoices')
@Index(['tenantId'])
@Index(['subscriptionId'])
@Index(['status'])
@Index(['dueDate'])
@Unique(['invoiceNumber'])
export class SubscriptionInvoice {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ name: 'subscription_id', type: 'integer' })
  subscriptionId: number;

  @ManyToOne(() => OrganisationSubscription, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'subscription_id' })
  subscription: OrganisationSubscription;

  @Column({ name: 'tenant_id', type: 'integer' })
  tenantId: number;

  @Column({ name: 'invoice_number', type: 'varchar', length: 64 })
  invoiceNumber: string;

  @Column({ name: 'period_start', type: 'date' })
  periodStart: string;

  @Column({ name: 'period_end', type: 'date' })
  periodEnd: string;

  @Column({ name: 'due_date', type: 'date' })
  dueDate: string;

  /** End of grace window (Kampala end-of-day of due_date + grace). Null if grace=0 means due end-of-day. */
  @Column({ name: 'grace_ends_at', type: 'timestamptz', nullable: true })
  graceEndsAt: Date | null;

  @Column({
    name: 'amount_due',
    type: 'decimal',
    precision: 18,
    scale: 2,
    transformer: new ColumnNumericTransformer(),
  })
  amountDue: number;

  @Column({
    name: 'amount_paid',
    type: 'decimal',
    precision: 18,
    scale: 2,
    default: 0,
    transformer: new ColumnNumericTransformer(),
  })
  amountPaid: number;

  @Column({ type: 'varchar', length: 24, default: 'DRAFT' })
  status: InvoiceStatus;

  @Column({ name: 'issued_at', type: 'timestamptz', nullable: true })
  issuedAt: Date | null;

  @Column({ name: 'paid_at', type: 'timestamptz', nullable: true })
  paidAt: Date | null;

  @Column({ type: 'text', nullable: true })
  notes: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
