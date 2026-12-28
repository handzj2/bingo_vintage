import {
  Controller, Get, Patch, Param, ForbiddenException, ParseIntPipe, UseGuards, Request,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../auth/guards/permission.guard';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { AuthRequest } from '../../common/helpers/role-helper';
import { NotificationsService } from './notifications.service';

@ApiTags('Notifications')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionGuard)
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly service: NotificationsService) {}

  @RequirePermission('notification.view')
  @Get('pending-count')
  @ApiOperation({ summary: 'Unread notification count for current user' })
  async pendingCount(@Request() req: AuthRequest) {
    const tenantId = req.user.tenantId;
    const userId = req.user.userId ?? req.user.id;
    const count = await this.service.pendingCount(tenantId, userId);
    return { count };
  }

  @RequirePermission('notification.view')
  @Get()
  @ApiOperation({ summary: 'List notifications for current user' })
  async list(@Request() req: AuthRequest) {
    const tenantId = req.user.tenantId;
    const userId = req.user.userId ?? req.user.id;
    return this.service.listForUser(tenantId, userId);
  }

  // A user's own notices need only a session: an announcement must reach roles without 'notification.view'.
  // Every query below is scoped to the caller's own tenant and user id.
  @Get('persistent')
  @ApiOperation({ summary: 'Open persistent notices for current user' })
  async persistent(@Request() req: AuthRequest) {
    return this.service.listPersistent(req.user.tenantId, req.user.userId ?? req.user.id);
  }

  @Patch(':id/dismiss')
  @ApiOperation({ summary: 'Close a persistent notice' })
  async dismiss(@Param('id', ParseIntPipe) id: number, @Request() req: AuthRequest) {
    if ((req.user as any).impersonator) {
      throw new ForbiddenException('Notices cannot be closed while impersonating a user');
    }
    await this.service.dismiss(id, req.user.tenantId, req.user.userId ?? req.user.id);
    return { ok: true };
  }

  @Patch(':id/seen')
  @ApiOperation({ summary: 'Record that a notice was shown on screen' })
  async seen(@Param('id', ParseIntPipe) id: number, @Request() req: AuthRequest) {
    if (!(req.user as any).impersonator) {
      await this.service.markSeen(id, req.user.tenantId, req.user.userId ?? req.user.id);
    }
    return { ok: true };
  }

  @RequirePermission('notification.view')
  @Patch(':id/read')
  @ApiOperation({ summary: 'Mark one notification as read' })
  async markRead(@Param('id', ParseIntPipe) id: number, @Request() req: AuthRequest) {
    const tenantId = req.user.tenantId;
    const userId = req.user.userId ?? req.user.id;
    await this.service.markRead(id, tenantId, userId);
    return { ok: true };
  }

  @RequirePermission('notification.view')
  @Patch('mark-all-read')
  @ApiOperation({ summary: 'Mark all notifications as read' })
  async markAllRead(@Request() req: AuthRequest) {
    const tenantId = req.user.tenantId;
    const userId = req.user.userId ?? req.user.id;
    await this.service.markAllRead(tenantId, userId);
    return { ok: true };
  }
}
