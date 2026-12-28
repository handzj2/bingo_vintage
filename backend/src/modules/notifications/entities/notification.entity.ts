import {
  Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, Index,
} from 'typeorm';

export type NoticeSeverity = 'info' | 'success' | 'warning' | 'danger';

@Entity('notifications')
@Index(['tenantId', 'userId', 'isRead'])
@Index(['tenantId', 'createdAt'])
export class Notification {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ name: 'tenant_id' })
  tenantId: number;

  @Column({ name: 'user_id' })
  userId: number;

  @Column({ name: 'branch_id', nullable: true })
  branchId: number | null;

  @Column({ length: 64 })
  type: string;

  @Column({ length: 200 })
  title: string;

  @Column({ type: 'text', nullable: true })
  body: string | null;

  @Column({ name: 'link_path', length: 255, nullable: true })
  linkPath: string | null;

  @Column({ name: 'entity_type', length: 64, nullable: true })
  entityType: string | null;

  @Column({ name: 'entity_id', nullable: true })
  entityId: number | null;

  @Column({ name: 'is_read', default: false })
  isRead: boolean;

  @Column({ name: 'read_at', type: 'timestamptz', nullable: true })
  readAt: Date | null;

  @Column({ name: 'is_persistent', default: false })
  isPersistent: boolean;

  @Column({ type: 'varchar', length: 10, default: 'info' })
  severity: NoticeSeverity;

  @Column({ name: 'dismissed_at', type: 'timestamptz', nullable: true })
  dismissedAt: Date | null;

  @Column({ name: 'seen_at', type: 'timestamptz', nullable: true })
  seenAt: Date | null;

  @Column({ name: 'resolved_at', type: 'timestamptz', nullable: true })
  resolvedAt: Date | null;

  @Column({ type: 'varchar', length: 60, nullable: true })
  resolution: string | null;

  @Column({ name: 'event_key', type: 'varchar', length: 120, nullable: true })
  eventKey: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
