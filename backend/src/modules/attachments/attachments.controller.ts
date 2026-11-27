import {
  Controller, Get, Post, Param, ParseIntPipe, UseGuards, Request, Query, Req, Res, BadRequestException,
  PayloadTooLargeException, Body,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../auth/guards/permission.guard';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { AuthRequest } from '../../common/helpers/role-helper';
import { AttachmentsService, MAX_ATTACHMENT_BYTES } from './attachments.service';

/** Reads the raw request body with a hard size cap, so an oversized upload is cut off instead of buffered. */
async function readBody(req: ExpressRequest, limit: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw new PayloadTooLargeException('File exceeds the 5 MB limit');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += b.length;
    if (size > limit) throw new PayloadTooLargeException('File exceeds the 5 MB limit');
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

@ApiTags('Attachments')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionGuard)
@Controller('attachments')
export class AttachmentsController {
  constructor(private readonly service: AttachmentsService) {}

  @RequirePermission('attachment.upload')
  @Post('upload')
  @ApiOperation({ summary: 'Upload a file privately. Body = the raw file; query: entityType, entityId, fileName' })
  async upload(
    @Req() raw: ExpressRequest,
    @Query('entityType') entityType: string,
    @Query('entityId', ParseIntPipe) entityId: number,
    @Query('fileName') fileName: string,
    @Query('description') description: string | undefined,
    @Request() req: AuthRequest,
  ) {
    const type = String(raw.headers['content-type'] ?? '');
    if (type.startsWith('application/json') || type.startsWith('multipart/') || type.startsWith('application/x-www-form-urlencoded')) {
      throw new BadRequestException('Send the file itself as the request body (not JSON or a form)');
    }
    const content = await readBody(raw, MAX_ATTACHMENT_BYTES);
    return this.service.upload({
      tenantId: req.user.tenantId, branchId: req.user.branchId ?? null, entityType, entityId,
      fileName: fileName ?? '', content, description, uploadedById: req.user.userId ?? req.user.id,
    });
  }

  @RequirePermission('attachment.view')
  @Get()
  @ApiOperation({ summary: 'List attachments for an entity' })
  list(@Query('entityType') entityType: string, @Query('entityId', ParseIntPipe) entityId: number, @Request() req: AuthRequest) {
    return this.service.listForEntity(req.user.tenantId, entityType, entityId);
  }

  @RequirePermission('attachment.view')
  @Get(':id')
  @ApiOperation({ summary: 'Attachment metadata (no content, no public URL)' })
  getOne(@Param('id', ParseIntPipe) id: number, @Request() req: AuthRequest) {
    return this.service.getOne(id, req.user.tenantId);
  }

  @RequirePermission('attachment.view')
  @Get(':id/download')
  @ApiOperation({ summary: 'Download the file (authenticated, tenant-scoped, audited)' })
  async download(@Param('id', ParseIntPipe) id: number, @Request() req: AuthRequest, @Res() res: ExpressResponse) {
    const { meta, content } = await this.service.download(id, req.user.tenantId, req.user.userId ?? req.user.id);
    res.set({
      'Content-Type': meta.mimeType,
      'Content-Length': String(content.length),
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(meta.fileName)}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    });
    res.end(content);
  }

  @RequirePermission('attachment.upload')
  @Post(':id/remove')
  @ApiOperation({ summary: 'Remove (hide) an attachment; the file is retained for audit' })
  async remove(@Param('id', ParseIntPipe) id: number, @Body() body: { reason?: string }, @Request() req: AuthRequest) {
    await this.service.remove(id, req.user.tenantId, Number(req.user.userId ?? req.user.id), body?.reason ?? '');
    return { removed: true };
  }
}
