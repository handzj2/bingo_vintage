import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { PublishAnnouncementDto } from './dto/publish-announcement.dto';

const COUNTS = `
  COUNT(n.id)::int AS delivered,
  COUNT(n.seen_at)::int AS seen,
  COUNT(n.dismissed_at)::int AS dismissed`;

@Injectable()
export class AnnouncementsService {
  constructor(private readonly dataSource: DataSource) {}

  /** Organisations that can be addressed, with active-user counts per role. */
  async recipients() {
    return this.dataSource.query(`
      SELECT t.id, t.name, t.is_active AS "isActive",
             COUNT(u.id)::int AS "total",
             COUNT(u.id) FILTER (WHERE lower(r.name) = 'admin')::int AS "admin",
             COUNT(u.id) FILTER (WHERE lower(r.name) = 'manager')::int AS "manager",
             COUNT(u.id) FILTER (WHERE lower(r.name) = 'cashier')::int AS "cashier",
             COUNT(u.id) FILTER (WHERE lower(r.name) = 'loan_officer')::int AS "loan_officer"
        FROM tenants t
        LEFT JOIN users u ON u.tenant_id = t.id AND u.is_active = true
        LEFT JOIN roles r ON r.id = u.role_id
       WHERE t.id <> 0
       GROUP BY t.id
       ORDER BY t.name`);
  }

  async publish(dto: PublishAnnouncementDto, actorUserId: number) {
    const tenantIds = [...new Set(dto.tenantIds)];
    return this.dataSource.transaction(async (em) => {
      const found = await em.query(`SELECT id FROM tenants WHERE id = ANY($1) AND id <> 0`, [tenantIds]);
      if (found.length !== tenantIds.length) throw new BadRequestException('Unknown organisation selected');

      const inserted = await em.query(
        `INSERT INTO announcements (request_key, title, body, severity, roles, tenant_ids, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (request_key) DO NOTHING RETURNING id`,
        [dto.requestKey, dto.title.trim(), dto.body.trim(), dto.severity, dto.roles, tenantIds, actorUserId],
      );
      if (!inserted.length) {
        const [prior] = await em.query(`SELECT id FROM announcements WHERE request_key = $1`, [dto.requestKey]);
        const [c] = await em.query(`SELECT COUNT(*)::int AS c FROM notifications WHERE event_key = $1`, [
          `announce:${prior.id}`,
        ]);
        return { id: prior.id as number, recipients: c.c as number, alreadyPublished: true };
      }

      const id: number = inserted[0].id;
      // One statement: each user only ever receives a row carrying their own tenant.
      await em.query(
        `INSERT INTO notifications (tenant_id, user_id, type, title, body, severity, is_persistent, event_key,
                                    entity_type, entity_id, is_read, created_at)
         SELECT u.tenant_id, u.id, 'ANNOUNCEMENT', $1, $2, $3, true, $4, 'announcement', $5, false, NOW()
           FROM users u
           LEFT JOIN roles r ON r.id = u.role_id
          WHERE u.tenant_id = ANY($6) AND u.is_active = true
            AND (cardinality($7::text[]) = 0 OR lower(r.name) = ANY($7::text[]))`,
        [dto.title.trim(), dto.body.trim(), dto.severity, `announce:${id}`, id, tenantIds, dto.roles],
      );
      const [c] = await em.query(`SELECT COUNT(*)::int AS c FROM notifications WHERE event_key = $1`, [
        `announce:${id}`,
      ]);
      if (!c.c) throw new BadRequestException('No active users match that selection, so nothing was published');
      return { id, recipients: c.c as number, alreadyPublished: false };
    });
  }

  async list() {
    return this.dataSource.query(`
      SELECT a.id, a.title, a.severity, a.roles, a.created_at AS "createdAt",
             cardinality(a.tenant_ids) AS "organisations", ${COUNTS}
        FROM announcements a
        LEFT JOIN notifications n ON n.event_key = 'announce:' || a.id
       GROUP BY a.id
       ORDER BY a.id DESC
       LIMIT 100`);
  }

  async detail(id: number) {
    const [a] = await this.dataSource.query(
      `SELECT id, title, body, severity, roles, created_at AS "createdAt" FROM announcements WHERE id = $1`,
      [id],
    );
    if (!a) throw new NotFoundException('Announcement not found');
    const recipients = await this.dataSource.query(
      `SELECT t.name AS "organisation", u.username, r.name AS "role",
              n.created_at AS "deliveredAt", n.seen_at AS "seenAt", n.dismissed_at AS "dismissedAt"
         FROM notifications n
         JOIN users u ON u.id = n.user_id
         JOIN tenants t ON t.id = n.tenant_id
         LEFT JOIN roles r ON r.id = u.role_id
        WHERE n.event_key = $1
        ORDER BY t.name, u.username`,
      [`announce:${id}`],
    );
    return { ...a, recipients };
  }
}
