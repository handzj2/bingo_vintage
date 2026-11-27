import {
  Controller, Get, Post, Patch, Param, Query,
  ParseIntPipe, UseGuards, Request,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { assertAdmin, AuthRequest } from '../../common/helpers/role-helper';
import { SchedulesService } from './schedules.service';

@ApiTags('Schedules')
@ApiBearerAuth()
@Controller('schedules')
@UseGuards(JwtAuthGuard)
export class SchedulesController {
  constructor(private readonly schedulesService: SchedulesService) {}

  // Loan repayment schedule
  @Get('loan/:loanId')
  @ApiOperation({ summary: 'Get repayment schedule for a loan' })
  getLoanSchedule(
    @Param('loanId', ParseIntPipe) loanId: number,
    @Request() req: AuthRequest,
  ) {
    const tenantId = req.user?.tenantId;
    return this.schedulesService.getLoanSchedule(loanId, tenantId);
  }

  // Alerts
  @Get('alerts')
  @ApiOperation({ summary: 'Get all active alerts' })
  getAlerts(
    @Query('type')      type?: string,
    @Query('severity')  severity?: string,
    @Query('unread')    unread?: string,
    @Request() req?: AuthRequest,
  ) {
    return this.schedulesService.getAlerts({
      type,
      severity,
      unreadOnly: unread === 'true',
    }, req?.user?.tenantId);
  }

  @Get('alerts/summary')
  @ApiOperation({ summary: 'Alert counts summary for dashboard' })
  getAlertSummary(@Request() req: AuthRequest) {
    return this.schedulesService.getAlertSummary(req.user?.tenantId);
  }

  @Patch('alerts/mark-all-read')
  @ApiOperation({ summary: 'Mark all alerts as read' })
  markAllRead(@Request() req: AuthRequest) {
    return this.schedulesService.markAllRead(req.user?.tenantId);
  }

  @Patch('alerts/:id/read')
  @ApiOperation({ summary: 'Mark alert as read' })
  markRead(@Param('id', ParseIntPipe) id: number, @Request() req: AuthRequest) {
    return this.schedulesService.markAlertRead(id, req.user?.tenantId);
  }

  @Patch('alerts/:id/resolve')
  @ApiOperation({ summary: 'Resolve an alert' })
  resolveAlert(@Param('id', ParseIntPipe) id: number, @Request() req: AuthRequest) {
    const who = req.user?.username || req.user?.email || 'system';
    return this.schedulesService.resolveAlert(id, who, req.user?.tenantId);
  }

  // Manual overdue scan trigger (admin)
  @Post('run-overdue-scan')
  @ApiOperation({ summary: 'Admin: manually trigger overdue detection scan' })
  runScan(@Request() req: AuthRequest) {
    assertAdmin(req.user, 'Admin only: manual overdue scan');
    return this.schedulesService.runOverdueScan();
  }
}