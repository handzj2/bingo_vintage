import { Injectable, BadRequestException, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { createHash } from 'crypto';
import { Attachment } from './entities/attachment.entity';
import { AuditService } from '../audit/audit.service';
import { detectMime } from './attachment-type.util';

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

/** Entity types that may carry attachments, and the table that proves the entity belongs to the tenant. */
const ENTITY_TABLES: Readonly<Record<string, string>> = {
  client: 'clients',
  loan: 'loans',
  reservation: 'reservations',
  handover: 'handovers',
  recovery_case: 'recovery_cases',
  fin_transaction: 'fin_transactions',
  deposit: 'client_deposits',
  remittance_batch: 'remittance_batches',
  bike: 'bikes',
};

function safeFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[^\w.\- ()]/g, '_').trim().slice(0, 200);
  if (!cleaned || cleaned.startsWith('.')) throw new BadRequestException('A valid file name is required');
  return cleaned;
}

/**
 * Private file storage. Files are stored in the database (private by construction, transactional, no public URL).
 * The client never supplies a storage key; the type is detected from the file's own bytes; every read is tenant-scoped
 * and audited. Files are never deleted, only marked removed.
 */
@Injectable()
export class AttachmentsService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Attachment) private readonly repo: Repository<Attachment>,
    private readonly audit: AuditService,
  ) {}

  async upload(params: {
    tenantId: number; branchId?: number | null; entityType: string; entityId: number; fileName: string;
    content: Buffer; description?: string; uploadedById?: number | null;
  }): Promise<Attachment> {
    const table = ENTITY_TABLES[params.entityType];
    if (!table) throw new BadRequestException(`Attachments are not supported for ${params.entityType}`);
    if (!Number.isInteger(params.entityId) || params.entityId <= 0) throw new BadRequestException('entityId must be a positive whole number');
    if (params.content.length === 0) throw new BadRequestException('The file is empty');
    if (params.content.length > MAX_ATTACHMENT_BYTES) throw new PayloadTooLargeException('File exceeds the 5 MB limit');
    const mime = detectMime(params.content);
    if (!mime) throw new BadRequestException('Only PDF, JPEG, PNG and WebP files are accepted');
    const fileName = safeFileName(params.fileName);

    // `table` comes from the fixed whitelist above, never from user input.
    const owned: { id: number }[] = await this.dataSource.query(
      `SELECT id FROM ${table} WHERE id = $1 AND tenant_id = $2`, [params.entityId, params.tenantId],
    );
    if (owned.length === 0) throw new NotFoundException(`${params.entityType} not found for this tenant`);

    const sha = createHash('sha256').update(params.content).digest('hex');
    const saved = await this.repo.save(this.repo.create({
      tenantId: params.tenantId, branchId: params.branchId ?? null, entityType: params.entityType, entityId: params.entityId,
      fileName, mimeType: mime, sizeBytes: params.content.length, storageKey: `db:${sha}`, storageBucket: 'database-private',
      uploadedById: params.uploadedById ?? null, description: params.description ?? null, content: params.content, sha256: sha,
    }));
    await this.audit.logAction({
      action: 'ATTACHMENT_UPLOADED', tableName: 'attachments', recordId: saved.id, tenantId: params.tenantId,
      user: String(params.uploadedById ?? ''), description: `${params.entityType} ${params.entityId}: ${fileName} (${mime}, ${params.content.length} bytes)`,
    });
    saved.content = null; // never hand the bytes back from an upload
    return saved;
  }

  async listForEntity(tenantId: number, entityType: string, entityId: number): Promise<Attachment[]> {
    return this.repo.createQueryBuilder('a')
      .where('a.tenant_id = :tenantId AND a.entity_type = :entityType AND a.entity_id = :entityId AND a.removed_at IS NULL',
        { tenantId, entityType, entityId })
      .orderBy('a.created_at', 'DESC')
      .getMany();
  }

  async getOne(id: number, tenantId: number): Promise<Attachment> {
    const row = await this.repo.findOne({ where: { id, tenantId } });
    if (!row || row.removedAt) throw new NotFoundException('Attachment not found');
    return row;
  }

  /** Returns the bytes for an authorised download and records who took them. */
  async download(id: number, tenantId: number, userId?: number): Promise<{ meta: Attachment; content: Buffer }> {
    const row = await this.repo.createQueryBuilder('a')
      .addSelect('a.content')
      .where('a.id = :id AND a.tenant_id = :tenantId AND a.removed_at IS NULL', { id, tenantId })
      .getOne();
    if (!row || !row.content) throw new NotFoundException('Attachment not found');
    const check = createHash('sha256').update(row.content).digest('hex');
    if (row.sha256 && check !== row.sha256) throw new BadRequestException('The stored file failed its integrity check');
    await this.audit.logAction({
      action: 'ATTACHMENT_DOWNLOADED', tableName: 'attachments', recordId: row.id, tenantId, user: String(userId ?? ''),
    });
    return { meta: row, content: row.content };
  }

  /** Files are never deleted: removal hides them and is audited. */
  async remove(id: number, tenantId: number, userId: number, reason: string): Promise<void> {
    if (!reason || reason.trim().length < 5) throw new BadRequestException('A reason is required');
    const res = await this.repo.createQueryBuilder().update(Attachment)
      .set({ removedAt: () => 'now()', removedById: userId })
      .where('id = :id AND tenant_id = :tenantId AND removed_at IS NULL', { id, tenantId }).execute();
    if (!res.affected) throw new NotFoundException('Attachment not found');
    await this.audit.logAction({
      action: 'ATTACHMENT_REMOVED', tableName: 'attachments', recordId: id, tenantId, user: String(userId), reason,
    });
  }
}
