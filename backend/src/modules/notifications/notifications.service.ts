import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Notification } from './entities/notification.entity';

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    @InjectRepository(Notification)
    private readonly repo: Repository<Notification>,
  ) {}

  async create(params: {
    tenantId: number;
    userId: number;
    branchId?: number | null;
    type: string;
    title: string;
    body?: string;
    linkPath?: string;
    entityType?: string;
    entityId?: number;
  }): Promise<Notification> {
    const n = this.repo.create({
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
    });
    return this.repo.save(n);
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

  /**
   * Tells every active admin of the tenant (except `excludeUserId`, normally the person who caused the event).
   * Best effort by design: it runs after the business transaction has committed, and a failure to notify must never
   * undo or block money movements, so failures are logged and not thrown.
   */
  async notifyAdmins(params: {
    tenantId: number; type: string; title: string; body?: string; linkPath?: string;
    entityType?: string; entityId?: number; excludeUserId?: number | null;
  }): Promise<void> {
    try {
      const admins: { id: number }[] = await this.repo.manager.query(
        `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
          WHERE u.tenant_id = $1 AND u.is_active = true AND lower(r.name) = 'admin'
            AND ($2::int IS NULL OR u.id <> $2)`,
        [params.tenantId, params.excludeUserId ?? null],
      );
      for (const a of admins) {
        await this.create({
          tenantId: params.tenantId, userId: a.id, type: params.type, title: params.title, body: params.body,
          linkPath: params.linkPath, entityType: params.entityType, entityId: params.entityId,
        });
      }
    } catch (err) {
      this.logger.warn(`Could not send ${params.type} notification: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
