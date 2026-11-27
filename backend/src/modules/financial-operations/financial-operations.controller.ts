import {
  Controller, Get, Post, Body, Param, ParseIntPipe, UseGuards, Request, Query, BadRequestException,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../auth/guards/permission.guard';
import { ModuleEntitlementGuard } from '../module-control/guards/module-entitlement.guard';
import { RequireModule } from '../module-control/decorators/require-module.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { AuthRequest } from '../../common/helpers/role-helper';
import { FinancialOperationsService } from './financial-operations.service';
import { FinOpsReportsService, ReportFilters } from './fin-ops-reports.service';
import { FinTxnType } from './entities/fin-transaction.entity';

/** Optional positive integer from a query string or body; rejects garbage instead of silently ignoring it. */
function optInt(v: unknown, name: string): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new BadRequestException(`${name} must be a positive whole number`);
  return n;
}
function reqInt(v: unknown, name: string): number {
  const n = optInt(v, name);
  if (n === undefined) throw new BadRequestException(`${name} is required`);
  return n;
}
function uid(req: AuthRequest): number {
  return Number(req.user.userId ?? req.user.id);
}
function filters(q: Record<string, string | undefined>): ReportFilters {
  return {
    branchId: optInt(q.branchId, 'branchId'), from: q.from, to: q.to, status: q.status,
    categoryId: optInt(q.categoryId, 'categoryId'), userId: optInt(q.userId, 'userId'),
  };
}

@ApiTags('Financial Operations')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionGuard, ModuleEntitlementGuard)
@RequireModule('financial_operations')
@Controller('financial-operations')
export class FinancialOperationsController {
  constructor(
    private readonly service: FinancialOperationsService,
    private readonly reports: FinOpsReportsService,
  ) {}

  // ── Reads ────────────────────────────────────────────────────────────────
  @RequirePermission('financial_operations.view')
  @Get('transactions')
  @ApiOperation({ summary: 'List financial transactions' })
  listTxns(@Request() req: AuthRequest, @Query('status') status?: string, @Query('limit') limit?: string) {
    return this.service.listTransactions(req.user.tenantId, { status, limit: limit ? Number(limit) : 50 });
  }

  @RequirePermission('financial_operations.view')
  @Get('deposits')
  @ApiOperation({ summary: 'List client deposits' })
  listDeposits(@Request() req: AuthRequest, @Query('clientId') clientId?: string) {
    return this.service.listDeposits(req.user.tenantId, optInt(clientId, 'clientId'));
  }

  @RequirePermission('financial_operations.view')
  @Get('categories')
  categories(@Request() req: AuthRequest) {
    return this.service.listCategories(req.user.tenantId);
  }

  @RequirePermission('financial_operations.view')
  @Get('field-collections')
  listFieldCollections(@Request() req: AuthRequest, @Query('status') status?: string, @Query('officerId') officerId?: string) {
    return this.service.listFieldCollections(req.user.tenantId, { status, officerId: optInt(officerId, 'officerId') });
  }

  @RequirePermission('financial_operations.view')
  @Get('remittances')
  listRemittances(@Request() req: AuthRequest, @Query('status') status?: string) {
    return this.service.listRemittances(req.user.tenantId, status);
  }

  // ── Requests (maker) ─────────────────────────────────────────────────────
  @RequirePermission('financial_operations.create')
  @Post('receive')
  @ApiOperation({ summary: 'Request money in / out / deposit / fine / other. Needs approval by a different user.' })
  receive(@Body() body: Record<string, unknown>, @Request() req: AuthRequest) {
    return this.service.receiveMoney({
      tenantId: req.user.tenantId,
      branchId: optInt(body.branchId, 'branchId') ?? req.user.branchId ?? null,
      amount: Number(body.amount),
      type: (body.type as FinTxnType) || FinTxnType.MONEY_IN,
      categoryId: optInt(body.categoryId, 'categoryId'),
      clientId: optInt(body.clientId, 'clientId'),
      cashDrawerId: optInt(body.cashDrawerId, 'cashDrawerId'),
      reference: String(body.reference ?? ''),
      idempotencyKey: String(body.idempotencyKey ?? ''),
      description: body.description === undefined ? undefined : String(body.description),
      reason: body.reason === undefined ? undefined : String(body.reason),
      txnDate: body.txnDate === undefined ? undefined : String(body.txnDate),
      createdById: uid(req),
    });
  }

  @RequirePermission('financial_operations.create')
  @Post('deposits/:id/allocate')
  allocate(@Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>, @Request() req: AuthRequest) {
    return this.service.allocateDeposit({
      tenantId: req.user.tenantId, depositId: id, amount: Number(body.amount),
      loanId: optInt(body.loanId, 'loanId'), createdById: uid(req),
    });
  }

  @RequirePermission('financial_operations.create')
  @Post('deposits/:id/refund')
  @ApiOperation({ summary: 'Request a refund of an unallocated deposit. Paid out only when a different user approves it.' })
  refund(@Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>, @Request() req: AuthRequest) {
    return this.service.refundDeposit({
      tenantId: req.user.tenantId, depositId: id, amount: Number(body.amount),
      cashDrawerId: optInt(body.cashDrawerId, 'cashDrawerId'), reference: String(body.reference ?? ''),
      idempotencyKey: String(body.idempotencyKey ?? ''), reason: body.reason === undefined ? undefined : String(body.reason),
      createdById: uid(req),
    });
  }

  @RequirePermission('financial_operations.transfer')
  @Post('transfers')
  @ApiOperation({ summary: 'Request a cash/bank transfer (drawer or bank account on each side)' })
  transfer(@Body() body: Record<string, unknown>, @Request() req: AuthRequest) {
    return this.service.createTransfer({
      tenantId: req.user.tenantId, branchId: optInt(body.branchId, 'branchId') ?? req.user.branchId ?? null,
      amount: Number(body.amount),
      fromDrawerId: optInt(body.fromDrawerId, 'fromDrawerId'), fromAccountId: optInt(body.fromAccountId, 'fromAccountId'),
      toDrawerId: optInt(body.toDrawerId, 'toDrawerId'), toAccountId: optInt(body.toAccountId, 'toAccountId'),
      reference: String(body.reference ?? ''), idempotencyKey: String(body.idempotencyKey ?? ''),
      reason: body.reason === undefined ? undefined : String(body.reason),
      txnDate: body.txnDate === undefined ? undefined : String(body.txnDate), createdById: uid(req),
    });
  }

  @RequirePermission('financial_operations.reverse')
  @Post('transactions/:id/reverse')
  @ApiOperation({ summary: 'Request reversal of a posted transaction (second user must approve)' })
  reverse(@Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>, @Request() req: AuthRequest) {
    return this.service.requestReversal({ tenantId: req.user.tenantId, txnId: id, userId: uid(req), reason: String(body.reason ?? '') });
  }

  // ── Decisions (checker) ──────────────────────────────────────────────────
  @RequirePermission('financial_operations.approve')
  @Post('transactions/:id/approve')
  @ApiOperation({ summary: 'Approve and post (must be a different user from the creator)' })
  approve(@Param('id', ParseIntPipe) id: number, @Request() req: AuthRequest) {
    return this.service.approveTransaction({ tenantId: req.user.tenantId, txnId: id, approverId: uid(req) });
  }

  @RequirePermission('financial_operations.approve')
  @Post('transactions/:id/reject')
  reject(@Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>, @Request() req: AuthRequest) {
    return this.service.rejectTransaction({ tenantId: req.user.tenantId, txnId: id, userId: uid(req), reason: String(body.reason ?? '') });
  }

  // ── Field collections and remittances ────────────────────────────────────
  @RequirePermission('financial_operations.manage_field_collections')
  @Post('field-collections')
  @ApiOperation({ summary: 'Record a field collection (officer-held; not branch cash)' })
  recordCollection(@Body() body: Record<string, unknown>, @Request() req: AuthRequest) {
    return this.service.recordFieldCollection({
      tenantId: req.user.tenantId, branchId: optInt(body.branchId, 'branchId') ?? req.user.branchId ?? null,
      officerId: uid(req), amount: Number(body.amount),
      collectionType: body.collectionType === 'FINE' ? 'FINE' : 'OTHER_INCOME',
      categoryId: optInt(body.categoryId, 'categoryId'), clientId: optInt(body.clientId, 'clientId'),
      reference: String(body.reference ?? ''), collectionDate: body.collectionDate === undefined ? undefined : String(body.collectionDate),
      method: body.method === undefined ? undefined : String(body.method), notes: body.notes === undefined ? undefined : String(body.notes),
    });
  }

  @RequirePermission('financial_operations.manage_field_collections')
  @Post('remittances')
  @ApiOperation({ summary: 'Bundle your held collections into a remittance for a cashier to confirm' })
  createRemittance(@Body() body: { collectionIds?: unknown[] }, @Request() req: AuthRequest) {
    return this.service.createRemittance({
      tenantId: req.user.tenantId, branchId: req.user.branchId ?? null, officerId: uid(req),
      collectionIds: Array.isArray(body.collectionIds) ? body.collectionIds.map(Number) : [],
    });
  }

  @RequirePermission('financial_operations.confirm_remittance')
  @Post('remittances/:id/confirm')
  @ApiOperation({ summary: 'Confirm the cash actually received into a drawer' })
  confirmRemittance(@Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>, @Request() req: AuthRequest) {
    return this.service.confirmRemittance({
      tenantId: req.user.tenantId, batchId: id, actualAmount: Number(body.actualAmount),
      cashDrawerId: reqInt(body.cashDrawerId, 'cashDrawerId'), confirmerId: uid(req),
      explanation: body.explanation === undefined ? undefined : String(body.explanation),
    });
  }

  @RequirePermission('financial_operations.confirm_remittance')
  @Post('remittances/:id/reject')
  rejectRemittance(@Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>, @Request() req: AuthRequest) {
    return this.service.rejectRemittance({ tenantId: req.user.tenantId, batchId: id, userId: uid(req), reason: String(body.reason ?? '') });
  }

  // ── Reports and reconciliation ───────────────────────────────────────────
  @RequirePermission('financial_operations.report')
  @Get('reports/daily-position')
  dailyPosition(@Request() req: AuthRequest, @Query() q: Record<string, string | undefined>) {
    return this.reports.dailyPosition(req.user.tenantId, filters(q));
  }

  @RequirePermission('financial_operations.report')
  @Get('reports/deposit-liability')
  depositLiability(@Request() req: AuthRequest, @Query() q: Record<string, string | undefined>) {
    return this.reports.depositLiability(req.user.tenantId, { ...filters(q), clientId: optInt(q.clientId, 'clientId') });
  }

  @RequirePermission('financial_operations.report')
  @Get('reports/unremitted')
  unremitted(@Request() req: AuthRequest, @Query() q: Record<string, string | undefined>) {
    return this.reports.unremitted(req.user.tenantId, { ...filters(q), overdueDays: q.overdueDays === undefined ? undefined : Number(q.overdueDays) });
  }

  @RequirePermission('financial_operations.report')
  @Get('reports/remittance-discrepancies')
  discrepancies(@Request() req: AuthRequest, @Query() q: Record<string, string | undefined>) {
    return this.reports.remittanceDiscrepancies(req.user.tenantId, filters(q));
  }

  @RequirePermission('financial_operations.report')
  @Get('reports/transfers')
  transfersReport(@Request() req: AuthRequest, @Query() q: Record<string, string | undefined>) {
    return this.reports.transfers(req.user.tenantId, filters(q));
  }

  @RequirePermission('financial_operations.report')
  @Get('reports/income-by-category')
  income(@Request() req: AuthRequest, @Query() q: Record<string, string | undefined>) {
    return this.reports.incomeByCategory(req.user.tenantId, filters(q));
  }

  @RequirePermission('financial_operations.report')
  @Get('reports/status-summary')
  statusSummary(@Request() req: AuthRequest, @Query() q: Record<string, string | undefined>) {
    return this.reports.statusSummary(req.user.tenantId, filters(q));
  }

  @RequirePermission('financial_operations.reconcile')
  @Get('reconciliation')
  @ApiOperation({ summary: 'Integrity reconciliation of financial operations against the ledger (read-only)' })
  reconcile(@Request() req: AuthRequest) {
    return this.reports.reconcile(req.user.tenantId);
  }
}
