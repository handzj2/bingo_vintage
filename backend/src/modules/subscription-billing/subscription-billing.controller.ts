import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  ParseIntPipe,
  UseGuards,
  Request,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SuperAdminGuard } from '../superadmin/guards/superadmin.guard';
import { AuthRequest } from '../../common/helpers/role-helper';
import { SubscriptionService } from './subscription.service';
import { SubscriptionPaymentService } from './subscription-payment.service';
import { BillingAccessService } from './billing-access.service';
import { CreateSubscriptionDto } from './dto/create-subscription.dto';
import { UpdateSubscriptionDto } from './dto/update-subscription.dto';
import {
  RecordSubscriptionPaymentDto,
  ReversePaymentDto,
  UpdateSubscriptionPaymentMetaDto,
} from './dto/record-payment.dto';

@ApiTags('Subscription Billing')
@ApiBearerAuth()
@Controller('superadmin/billing')
@UseGuards(JwtAuthGuard, SuperAdminGuard)
export class SubscriptionBillingController {
  constructor(
    private readonly subscriptions: SubscriptionService,
    private readonly payments: SubscriptionPaymentService,
    private readonly access: BillingAccessService,
  ) {}

  @Get('dashboard')
  @ApiOperation({ summary: 'Billing dashboard aggregates' })
  dashboard() {
    return this.subscriptions.dashboardStats();
  }

  @Get('subscriptions')
  @ApiOperation({ summary: 'List organisation subscriptions' })
  list(
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('overdueOnly') overdueOnly?: string,
  ) {
    return this.subscriptions.listSubscriptions({
      status,
      search,
      overdueOnly: overdueOnly === 'true',
    });
  }

  @Get('subscriptions/tenant/:tenantId')
  @ApiOperation({ summary: 'Full billing profile for a tenant' })
  byTenant(@Param('tenantId', ParseIntPipe) tenantId: number) {
    return this.subscriptions.getByTenant(tenantId);
  }

  @Get('subscriptions/:id')
  @ApiOperation({ summary: 'Get subscription by id' })
  byId(@Param('id', ParseIntPipe) id: number) {
    return this.subscriptions.getById(id);
  }

  @Post('subscriptions')
  @ApiOperation({ summary: 'Configure subscription for an organisation' })
  create(@Body() dto: CreateSubscriptionDto, @Request() req: AuthRequest) {
    return this.subscriptions.create(dto, req.user.id);
  }

  @Patch('subscriptions/:id')
  @ApiOperation({ summary: 'Update future subscription terms' })
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateSubscriptionDto,
    @Request() req: AuthRequest,
  ) {
    return this.subscriptions.update(id, dto, req.user.id);
  }

  @Post('payments')
  @ApiOperation({ summary: 'Record a subscription payment' })
  recordPayment(
    @Body() dto: RecordSubscriptionPaymentDto,
    @Request() req: AuthRequest,
  ) {
    return this.payments.recordPayment(dto, req.user.id);
  }

  @Post('payments/:id/reverse')
  @ApiOperation({ summary: 'Reverse a subscription payment' })
  reverse(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ReversePaymentDto,
    @Request() req: AuthRequest,
  ) {
    return this.payments.reversePayment(id, dto, req.user.id);
  }


  @Patch('payments/:id/metadata')
  @ApiOperation({ summary: 'Edit payment reference fields only (not amount). Audited.' })
  updatePaymentMeta(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateSubscriptionPaymentMetaDto,
    @Request() req: AuthRequest,
  ) {
    return this.payments.updatePaymentMetadata(id, dto, req.user.id);
  }

  @Post('subscriptions/:id/suspend')
  @ApiOperation({ summary: 'Manually suspend for billing' })
  suspend(
    @Param('id', ParseIntPipe) id: number,
    @Body('reason') reason: string,
    @Body('customerReason') customerReason: string,
    @Request() req: AuthRequest,
  ) {
    return this.access.manualSuspend(id, reason || 'Manual suspension', req.user.id, String(customerReason ?? '').trim().slice(0, 500));
  }

  @Post('subscriptions/:id/reactivate')
  @ApiOperation({ summary: 'Manually reactivate' })
  reactivate(
    @Param('id', ParseIntPipe) id: number,
    @Body('reason') reason: string,
    @Request() req: AuthRequest,
  ) {
    return this.access.manualReactivate(
      id,
      reason || 'Manual reactivation',
      req.user.id,
    );
  }
}

/**
 * Client-facing read-only billing view (tenant-scoped).
 */
@ApiTags('My Billing')
@ApiBearerAuth()
@Controller('billing')
@UseGuards(JwtAuthGuard)
export class ClientBillingController {
  constructor(private readonly subscriptions: SubscriptionService) {}

  @Get('me')
  @ApiOperation({ summary: 'Current organisation billing summary' })
  async me(@Request() req: AuthRequest) {
    const tenantId = req.user?.tenantId;
    if (!tenantId) {
      return { subscription: null, message: 'No tenant context' };
    }
    const profile = await this.subscriptions.getByTenant(tenantId);
    if (!profile) {
      return { subscription: null, message: 'No subscription configured' };
    }
    // Strip internal admin fields
    const { subscription, invoices, payments } = profile;
    return {
      subscription: {
        amount: subscription.amount,
        currency: subscription.currency,
        frequency: subscription.frequency,
        nextDueAt: subscription.nextDueAt,
        paidThroughDate: subscription.paidThroughDate,
        outstandingBalance: subscription.outstandingBalance,
        status: subscription.status,
        countdownSeconds: (subscription as any).countdownSeconds,
        countdownLabel: (subscription as any).countdownLabel,
        gracePeriodDays: subscription.gracePeriodDays,
      },
      invoices: (invoices || []).map((i: any) => ({
        invoiceNumber: i.invoiceNumber,
        periodStart: i.periodStart,
        periodEnd: i.periodEnd,
        dueDate: i.dueDate,
        amountDue: i.amountDue,
        amountPaid: i.amountPaid,
        status: i.status,
      })),
      payments: (payments || [])
        .filter((p: any) => p.status === 'COMPLETED')
        .map((p: any) => ({
          amount: p.amount,
          currency: p.currency,
          paymentDate: p.payment_date || p.paymentDate,
          method: p.method,
          transactionRef: p.transaction_ref || p.transactionRef,
          receiptRef: p.receipt_ref || p.receiptRef,
        })),
    };
  }
}
