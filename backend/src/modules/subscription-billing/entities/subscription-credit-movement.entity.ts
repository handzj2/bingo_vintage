import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { ColumnNumericTransformer } from '../../../common/utils/numeric.transformer';
import { OrganisationSubscription } from './organisation-subscription.entity';
import { SubscriptionPayment } from './subscription-payment.entity';
import { SubscriptionInvoice } from './subscription-invoice.entity';

export type CreditMovementType = 'CREATED' | 'APPLIED' | 'REVERSED' | 'OPENING';

@Entity('subscription_credit_movements')
@Index(['subscriptionId', 'createdAt'])
@Index(['paymentId'])
@Index(['invoiceId'])
export class SubscriptionCreditMovement {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ name: 'tenant_id', type: 'integer' })
  tenantId: number;

  @Column({ name: 'subscription_id', type: 'integer' })
  subscriptionId: number;

  @ManyToOne(() => OrganisationSubscription, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'subscription_id' })
  subscription: OrganisationSubscription;

  @Column({ name: 'payment_id', type: 'integer', nullable: true })
  paymentId: number | null;

  @ManyToOne(() => SubscriptionPayment, { onDelete: 'RESTRICT', nullable: true })
  @JoinColumn({ name: 'payment_id' })
  payment: SubscriptionPayment | null;

  @Column({ name: 'invoice_id', type: 'integer', nullable: true })
  invoiceId: number | null;

  @ManyToOne(() => SubscriptionInvoice, { onDelete: 'RESTRICT', nullable: true })
  @JoinColumn({ name: 'invoice_id' })
  invoice: SubscriptionInvoice | null;

  @Column({ name: 'movement_type', type: 'varchar', length: 16 })
  movementType: CreditMovementType;

  @Column({
    type: 'decimal',
    precision: 18,
    scale: 2,
    transformer: new ColumnNumericTransformer(),
  })
  amount: number;

  @Column({ type: 'varchar', length: 8 })
  currency: string;

  @Column({ name: 'created_by', type: 'integer', nullable: true })
  createdBy: number | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
