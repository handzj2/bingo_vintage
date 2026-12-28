import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, IsNull, Repository } from 'typeorm';
import { Notification, NoticeSeverity } from './entities/notification.entity';

export interface NoticeInput {
  tenantId: number;
  branchId?: number | null;
  type: string;
  title: string;
  body?: string;
  linkPath?: string;
  entityType?: string;
  entityId?: number;
  persistent?: boolean;
  severity?: NoticeSeverity;
  eventKey?: string;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    @InjectRepository(Notification)
    private readonly repo: Repository<Notification>,
  ) {}

  async create(params: NoticeInput & { userId: number }, em?: EntityManager): Promise<Notification> {
    const repo = em ? em.getRepository(Notification) : this.repo;
    const row = {
      tenantId: params.tenantId,
      userId: params.userId,
      branchId: params.branchId ?? null,
      type: params.type,
      title: params.title,
      body: params.body ?? null,
      linkPath: params.linkPath ?? null,
      entityType: params.entityType ?? null,
      entityId: params.entityId ?? null,
      isRead: false,
      isPersistent: params.persistent ?? false,
      severity: params.severity ?? 'info',
      eventKey: params.eventKey ?? null,
    };
    if (!params.eventKey) return repo.save(repo.create(row));
    // The unique index decides, so two workers cannot both insert; a closed notice is never resurrected.
    await repo.createQueryBuilder().insert().values(row).orIgnore().execute();
    return repo.findOneOrFail({ where: { userId: params.userId, eventKey: params.eventKey } });
  }

  async pendingCount(tenantId: number, userId: number): Promise<number> {
    return this.repo.count({
      where: { tenantId, userId, isRead: false },
    });
  }

  async listForUser(tenantId: number, userId: number, limit = 50): Promise<Notification[]> {
    return this.repo.find({
      where: { tenantId, userId },
      order: { createdAt: 'DESC' },
      take: limit,
    });
  }

  async markRead(id: number, tenantId: number, userId: number): Promise<void> {
    await this.repo.update(
      { id, tenantId, userId },
      { isRead: true, readAt: new Date() },
    );
  }

  async markAllRead(tenantId: number, userId: number): Promise<void> {
    await this.repo.update(
      { tenantId, userId, isRead: false },
      { isRead: true, readAt: new Date() },
    );
  }

  /** Every notice this user has not closed. Resolved ones stay, labelled, until the user closes them. */
  async listPersistent(tenantId: number, userId: number): Promise<Notification[]> {
    return this.repo.find({
      where: { tenantId, userId, isPersistent: true, dismissedAt: IsNull() },
      order: { resolvedAt: { direction: 'DESC', nulls: 'FIRST' }, createdAt: 'DESC', id: 'DESC' },
    });
  }

  /** Closes the notice only: the history record, read status and billing are untouched. */
  async dismiss(id: number, tenantId: number, userId: number): Promise<void> {
    await this.repo.update(
      { id, tenantId, userId, dismissedAt: IsNull() },
      { dismissedAt: new Date() },
    );
  }

  /** Recorded the first time the notice is actually on the user's screen. */
  async markSeen(id: number, tenantId: number, userId: number): Promise<void> {
    await this.repo.update({ id, tenantId, userId, seenAt: IsNull() }, { seenAt: new Date() });
  }

  /** Marks notices as no longer current. Nothing is deleted or closed on the user's behalf. */
  async resolve(
    tenantId: number,
    types: string[],
    resolution: string,
    filter: { entityIds?: number[]; eventKey?: string } = {},
    em?: EntityManager,
  ): Promise<void> {
    if (filter.entityIds && !filter.entityIds.length) return;
    const repo = em ? em.getRepository(Notification) : this.repo;
    await repo.update(
      {
        tenantId,
        type: In(types),
        resolvedAt: IsNull(),
        ...(filter.entityIds ? { entityId: In(filter.entityIds) } : {}),
        ...(filter.eventKey ? { eventKey: filter.eventKey } : {}),
      },
      { resolvedAt: new Date(), resolution },
    );
  }

  /** Creates the notice for every active administrator of the organisation. Throws on failure. */
  async deliverToAdmins(
    params: NoticeInput & { excludeUserId?: number | null },
    em?: EntityManager,
  ): Promise<number> {
    const manager = em ?? this.repo.manager;
    const admins: { id: number }[] = await manager.query(
      `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
        WHERE u.tenant_id = $1 AND u.is_active = true AND lower(r.name) = 'admin'
          AND ($2::int IS NULL OR u.id <> $2)`,
      [params.tenantId, params.excludeUserId ?? null],
    );
    for (const a of admins) await this.create({ ...params, userId: a.id }, em);
    return admins.length;
  }

  /**
   * Best-effort form of deliverToAdmins for callers that have no retry of their own: it runs after the business
   * transaction has committed, so a failure to notify must never undo or block money movements.
   */
  async notifyAdmins(params: NoticeInput & { excludeUserId?: number | null }): Promise<void> {
    try {
      await this.deliverToAdmins(params);
    } catch (err) {
      this.logger.warn(`Could not send ${params.type} notification: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
