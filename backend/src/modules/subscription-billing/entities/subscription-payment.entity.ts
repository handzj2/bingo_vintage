import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { ColumnNumericTransformer } from '../../../common/utils/numeric.transformer';
import { OrganisationSubscription } from './organisation-subscription.entity';

export type SubscriptionPaymentMethod =
  | 'MOBILE_MONEY'
  | 'BANK_TRANSFER'
  | 'CASH'
  | 'OTHER';

export type SubscriptionPaymentStatus = 'COMPLETED' | 'REVERSED' | 'DISPUTED';

@Entity('subscription_payments')
@Index(['tenantId'])
@Index(['subscriptionId'])
@Index(['transactionRef'], { unique: true, where: '"transaction_ref" IS NOT NULL' })
@Index(['idempotencyKey'], { unique: true, where: '"idempotency_key" IS NOT NULL' })
export class SubscriptionPayment {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ name: 'tenant_id', type: 'integer' })
  tenantId: number;

  @Column({ name: 'subscription_id', type: 'integer' })
  subscriptionId: number;

  @ManyToOne(() => OrganisationSubscription, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'subscription_id' })
  subscription: OrganisationSubscription;

  @Column({
    type: 'decimal',
    precision: 18,
    scale: 2,
    transformer: new ColumnNumericTransformer(),
  })
  amount: number;

  @Column({ length: 8, default: 'UGX' })
  currency: string;

  @Column({ name: 'payment_date', type: 'date' })
  paymentDate: string;

  @Column({ type: 'varchar', length: 32 })
  method: SubscriptionPaymentMethod;

  @Column({ name: 'transaction_ref', type: 'varchar', length: 128, nullable: true })
  transactionRef: string | null;

  @Column({ name: 'receipt_ref', type: 'varchar', length: 128, nullable: true })
  receiptRef: string | null;

  @Column({ type: 'text', nullable: true })
  notes: string | null;

  @Column({ name: 'recorded_by', type: 'integer' })
  recordedBy: number;

  @Column({ type: 'varchar', length: 16, default: 'COMPLETED' })
  status: SubscriptionPaymentStatus;

  /** Links a reversal row back to the original payment. */
  @Column({ name: 'reverses_payment_id', type: 'integer', nullable: true })
  reversesPaymentId: number | null;

  @Column({ name: 'reversed_at', type: 'timestamptz', nullable: true })
  reversedAt: Date | null;

  @Column({ name: 'reversal_reason', type: 'text', nullable: true })
  reversalReason: string | null;

  @Column({ name: 'idempotency_key', type: 'varchar', length: 64, nullable: true })
  idempotencyKey: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
