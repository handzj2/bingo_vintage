import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  Unique,
} from 'typeorm';

export type ReminderStatus =
  | 'PENDING'
  | 'QUEUED'
  | 'SENT'
  | 'FAILED'
  | 'SKIPPED';

export type ReminderChannel = 'IN_APP' | 'SMS' | 'EMAIL';

@Entity('subscription_reminders')
@Index(['tenantId'])
@Index(['invoiceId'])
@Index(['scheduledFor', 'status'])
@Unique(['idempotencyKey'])
export class SubscriptionReminder {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ name: 'invoice_id', type: 'integer' })
  invoiceId: number;

  @Column({ name: 'subscription_id', type: 'integer' })
  subscriptionId: number;

  @Column({ name: 'tenant_id', type: 'integer' })
  tenantId: number;

  /** e.g. D-7, D-3, D-1, DUE, OVERDUE */
  @Column({ name: 'reminder_type', type: 'varchar', length: 16 })
  reminderType: string;

  @Column({ name: 'scheduled_for', type: 'timestamptz' })
  scheduledFor: Date;

  @Column({ type: 'varchar', length: 16, default: 'PENDING' })
  status: ReminderStatus;

  @Column({ type: 'varchar', length: 16, default: 'IN_APP' })
  channel: ReminderChannel;

  @Column({ type: 'integer', default: 0 })
  attempts: number;

  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError: string | null;

  @Column({ name: 'sent_at', type: 'timestamptz', nullable: true })
  sentAt: Date | null;

  @Column({ name: 'idempotency_key', type: 'varchar', length: 96 })
  idempotencyKey: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
