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
import { SubscriptionPayment } from './subscription-payment.entity';
import { SubscriptionInvoice } from './subscription-invoice.entity';

@Entity('subscription_payment_allocations')
@Index(['paymentId'])
@Index(['invoiceId'])
export class SubscriptionPaymentAllocation {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ name: 'payment_id', type: 'integer' })
  paymentId: number;

  @ManyToOne(() => SubscriptionPayment, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'payment_id' })
  payment: SubscriptionPayment;

  @Column({ name: 'invoice_id', type: 'integer' })
  invoiceId: number;

  @ManyToOne(() => SubscriptionInvoice, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'invoice_id' })
  invoice: SubscriptionInvoice;

  @Column({
    type: 'decimal',
    precision: 18,
    scale: 2,
    transformer: new ColumnNumericTransformer(),
  })
  amount: number;

  @Column({ name: 'reversed_at', type: 'timestamptz', nullable: true })
  reversedAt: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
