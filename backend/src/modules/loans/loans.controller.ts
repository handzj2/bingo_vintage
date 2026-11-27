// RBAC patch 2026-06-15: loan approval assertAdmin -> assertAdminOrManager
import { IsNumber, IsPositive, IsOptional, IsString, IsIn } from 'class-validator';
import { AdminApprovalDto } from './dto/admin-approval.dto';
import {
  Controller,
  Post,
  Body,
  Get,
  Param,
  ParseIntPipe,
  Query,
  BadRequestException,
  Request,
  UseGuards,
  SetMetadata,
  ForbiddenException,
  Put,
  Delete,
  Patch,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiProperty,
  ApiParam,
  ApiQuery,
  ApiBearerAuth,
  ApiResponse,
} from '@nestjs/swagger';
import { LoansService } from './loans.service';
import { BikeLoanCalculateDto } from './dto/bike-loan-calculate.dto';
import { CreateLoanDto } from './dto/create-loan.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { PermissionGuard } from '../auth/guards/permission.guard';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { BikesService } from '../bikes/bikes.service';
import { assertAdmin, assertRole, AuthRequest } from '../../common/helpers/role-helper';
import { ApplyLoanDto } from './dto/apply-loan.dto';
import { AuditService } from '../audit/audit.service';

// Safe error message extractor (unknown → string)
const errorMessage = (err: unknown, fallback: string): string =>
  err instanceof Error ? err.message : fallback;

// ==================== DTO DEFINITIONS ====================

export class CreateBikeLoanDto {
  @ApiProperty({ example: 1, description: 'Client ID' })
  @IsNumber()
  @IsPositive()
  client_id: number;

  @ApiProperty({ example: 1, required: false, description: 'Tenant-owned LoanProduct id. When provided, this product is the authoritative source of loan behavior.' })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  loan_product_id?: number;

  @ApiProperty({ example: 1, description: 'Bike ID', required: false })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  bike_id?: number;

  @ApiProperty({ example: 3000000, description: 'Deposit amount' })
  @IsNumber()
  @IsPositive()
  deposit: number;

  @ApiProperty({ example: 104, description: 'Loan term in weeks' })
  @IsNumber()
  @IsPositive()
  term_weeks: number;

  @ApiProperty({ example: 0.1, description: 'Interest rate (if applicable)', required: false })
  @IsOptional()
  @IsNumber()
  interest_rate?: number;

  @ApiProperty({ example: '2026-01-10', description: 'Policy reference', required: false })
  @IsOptional()
  @IsString()
  policyReference?: string;

  @ApiProperty({ description: 'Full bike price — used when bike_id is absent', required: false })
  @IsOptional()
  @IsNumber()
  principal_amount?: number;

  @ApiProperty({ description: 'Weekly instalment amount (resolved client-side)', required: false })
  @IsOptional()
  @IsNumber()
  weekly_installment?: number;

  @ApiProperty({ description: 'Audit/notes for policy trail', required: false })
  @IsOptional()
  @IsString()
  notes?: string;
}

export class CashLoanCalculateDto {
  @ApiProperty({ example: 5000000, description: 'Loan amount' })
  @IsNumber()
  amount: number;

  @ApiProperty({ example: 12, description: 'Loan term in months' })
  @IsNumber()
  termMonths: number;

  @ApiProperty({ example: 0.15, description: 'Annual interest rate' })
  @IsNumber()
  interestRate: number;

  @ApiProperty({
    example: '2024-01-01',
    description: 'Loan start date (optional)',
    required: false,
  })
  @IsOptional()
  @IsString()
  startDate?: string;
}

export class AdminReversalDto {
  @ApiProperty({
    example: 'Customer made advance payment, waiving late fee',
    description: 'Mandatory justification for the administrative balance correction',
  })
  @IsString()
  reason: string;

  @ApiProperty({ example: 5000000, description: 'Corrected loan balance' })
  @IsNumber()
  @IsOptional()
  newBalance?: number;
}

export class UpdateLoanDto {
  @ApiProperty({
    example: 'updated loan details',
    description: 'Updated loan information',
    required: false,
  })
  @IsOptional()
  @IsString()
  details?: string;

  @ApiProperty({ example: 5500000, description: 'Updated loan amount', required: false })
  @IsOptional()
  @IsNumber()
  amount?: number;
}

export class SearchLoansDto {
  @ApiProperty({ example: 'LN-2024-001', description: 'Search by loan number', required: false })
  @IsOptional()
  @IsString()
  loanNumber?: string;

  @ApiProperty({ example: 'John', description: 'Search by client name', required: false })
  @IsOptional()
  @IsString()
  clientName?: string;

  @ApiProperty({ example: 'active', description: 'Filter by status', required: false })
  @IsOptional()
  @IsString()
  status?: string;

  @ApiProperty({ example: 'cash', description: 'Filter by loan type', required: false })
  @IsOptional()
  @IsString()
  loanType?: string;

  @ApiProperty({ example: '2024-01-01', description: 'Start date for date range', required: false })
  @IsOptional()
  @IsString()
  startDate?: string;

  @ApiProperty({ example: '2024-12-31', description: 'End date for date range', required: false })
  @IsOptional()
  @IsString()
  endDate?: string;
}

// ==================== NEW: Edit Loan Details DTO ====================

export class EditLoanDetailsDto {
  @ApiProperty({ example: 150000, description: 'Corrected principal amount', required: false })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  principalAmount?: number;

  @ApiProperty({ example: 'bike', description: "Correct a loan recorded as the wrong kind: 'bike' or 'cash'. Switching needs the new term (weeks for bike, months for cash).", required: false })
  @IsOptional()
  @IsIn(['bike', 'cash'])
  loanType?: 'bike' | 'cash';

  @ApiProperty({ example: 104, description: 'Corrected term in weeks (bike loans)', required: false })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  termWeeks?: number;

  @ApiProperty({ example: 12, description: 'Corrected term in months (cash loans)', required: false })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  termMonths?: number;

  @ApiProperty({ example: 1442, description: 'Corrected weekly instalment amount', required: false })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  weeklyAmount?: number;

  @ApiProperty({ example: 0.15, description: 'Corrected annual interest rate', required: false })
  @IsOptional()
  @IsNumber()
  interestRate?: number;

  @ApiProperty({ example: '2026-06-01', description: 'Corrected start date', required: false })
  @IsOptional()
  @IsString()
  startDate?: string;

  @ApiProperty({ example: 120000, description: 'New remaining balance (optional, otherwise calculated)', required: false })
  @IsOptional()
  @IsNumber()
  newBalance?: number;
}

// ==================== MAIN CONTROLLER ====================

@ApiTags('Loans')
@Controller('loans')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
export class LoansController {
  constructor(
    private readonly loansService: LoansService,
    private readonly bikesService: BikesService,
    private readonly auditService: AuditService,
  ) {}

  // ==================== PUBLIC ENDPOINTS (ALL AUTHENTICATED ROLES) ====================

  @Post('apply')
  @ApiOperation({
    summary: 'Apply for a loan',
    description: 'Submit a loan application. All loans require admin approval.',
  })
  @ApiResponse({ status: 201, description: 'Loan application submitted successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  async apply(@Body() data: ApplyLoanDto, @Request() req: AuthRequest) {
    try {
      const user = req.user;
      return await this.loansService.applyForLoan(data, user);
    } catch (error) {
      throw new BadRequestException(errorMessage(error, 'Loan application failed'));
    }
  }

  @Get()
  @ApiOperation({
    summary: 'Get all loans with optional filters',
    description: 'Retrieve loans with optional filtering by status, type, date range, etc.',
  })
  @ApiQuery({ name: 'status',    required: false, description: 'Filter by status' })
  @ApiQuery({ name: 'type',      required: false, description: 'Filter by loan type' })
  @ApiQuery({ name: 'startDate', required: false, description: 'Filter by start date (YYYY-MM-DD)' })
  @ApiQuery({ name: 'endDate',   required: false, description: 'Filter by end date (YYYY-MM-DD)' })
  @ApiResponse({ status: 200, description: 'Loans retrieved successfully' })
  async findAll(
    @Request() req: AuthRequest,
    @Query('status')    status?:    string,
    @Query('type')      type?:      string,
    @Query('startDate') startDate?: string,
    @Query('endDate')   endDate?:   string,
    @Query('clientId')  clientId?:  string,
  ) {
    try {
      return await this.loansService.findAll({ status, type, startDate, endDate, clientId: clientId ? +clientId : undefined, tenantId: req.user?.tenantId });
    } catch (error) {
      throw new BadRequestException(errorMessage(error, 'Failed to fetch loans'));
    }
  }

  @Post('search')
  @ApiOperation({
    summary: 'Search loans with advanced filters',
    description: 'Search loans by multiple criteria including loan number, client name, etc.',
  })
  @ApiResponse({ status: 200, description: 'Search results retrieved successfully' })
  async searchLoans(@Body() searchDto: SearchLoansDto, @Request() req: AuthRequest) {
    try {
      // Phase 3: tenantId comes from the authenticated JWT — never from the request body
      return await this.loansService.searchLoans(searchDto, req.user?.tenantId);
    } catch (error) {
      throw new BadRequestException(errorMessage(error, 'Search failed'));
    }
  }

  // ==================== CALCULATION ENDPOINTS ====================

  @Post('cash/calculate')
  @ApiOperation({
    summary: 'Calculate cash loan EMI',
    description: 'Calculate monthly installments for cash loans with compound interest',
  })
  @ApiResponse({ status: 200, description: 'Calculation successful' })
  async calculateCashLoan(@Body() data: CashLoanCalculateDto) {
    try {
      return await this.loansService.calculateCashLoan(data);
    } catch (error) {
      throw new BadRequestException(errorMessage(error, 'Cash loan calculation failed'));
    }
  }

  @Post('bike/calculate')
  @ApiOperation({
    summary: 'Calculate bike loan terms',
    description: 'Calculate weekly flat-rate installment for bike loans',
  })
  @ApiResponse({ status: 200, description: 'Calculation successful' })
  async calculateBikeLoan(@Body() data: BikeLoanCalculateDto) {
    try {
      return await this.loansService.calculateBikeLoan(data);
    } catch (error) {
      throw new BadRequestException(errorMessage(error, 'Bike loan calculation failed'));
    }
  }

  @Get('bike/preview')
  @ApiOperation({
    summary: 'Preview bike loan options',
    description: 'Preview different bike loan scenarios',
  })
  @ApiQuery({ name: 'salePrice',     required: true,  type: Number, example: 15000000 })
  @ApiQuery({ name: 'deposit',       required: true,  type: Number, example: 3000000  })
  @ApiQuery({ name: 'targetWeeks',   required: false, type: Number, example: 104      })
  @ApiQuery({ name: 'targetMonthly', required: false, type: Number, example: 500000   })
  @ApiResponse({ status: 200, description: 'Preview generated successfully' })
  async previewBikeLoan(
    @Query('salePrice')     salePrice:     string,
    @Query('deposit')       deposit:       string,
    @Query('targetWeeks')   targetWeeks?:  string,
    @Query('targetMonthly') targetMonthly?: string,
  ) {
    try {
      return await this.loansService.previewBikeLoan({
        salePrice:     Number(salePrice),
        deposit:       Number(deposit),
        targetWeeks:   targetWeeks   ? Number(targetWeeks)   : undefined,
        targetMonthly: targetMonthly ? Number(targetMonthly) : undefined,
      });
    } catch (error) {
      throw new BadRequestException(errorMessage(error, 'Bike loan preview failed'));
    }
  }

  // ==================== SPECIALIZED LOAN CREATION ====================

  @Post('historical-import')
  @Roles('admin', 'superadmin')
  @ApiOperation({
    summary: 'Bulk import historical loans from parsed Excel ledger',
    description: 'Accepts pre-parsed records from the legacy Bingo Vintage Excel format. ' +
                 'Creates clients (find-or-create by phone), loans, and schedule rows per record.',
  })
  async historicalImport(
    @Body('records') records: any[],
    @Request() req: AuthRequest,
  ) {
    if (!Array.isArray(records) || records.length === 0) {
      return { success: 0, skipped: 0, errors: [{ client: 'all', error: 'No records provided' }] };
    }
    return this.loansService.historicalImport(
      records,
      req.user?.tenantId,
      req.user?.branchId,
    );
  }

  @Post('create-bike-loan')
  @ApiOperation({
    summary: 'Create a bike-specific loan',
    description: 'Creates a bike loan with system-calculated principal based on bike price (Policy [2026-01-10])',
  })
  @ApiResponse({ status: 201, description: 'Bike loan created successfully' })
  @ApiResponse({ status: 400, description: 'Invalid bike or deposit amount' })
  async createBikeLoan(@Body() bikeLoanDto: CreateBikeLoanDto, @Request() req: AuthRequest) {
    try {
      let bikePrice: number;
      if (bikeLoanDto.bike_id) {
        const bike = await this.bikesService.findOne(bikeLoanDto.bike_id, req.user?.tenantId);
        if (!bike) throw new BadRequestException('Bike not found');
        bikePrice = Number(bike.sale_price || bike.price || 0);
      } else {
        bikePrice = Number((bikeLoanDto as any).principal_amount || 0);
      }

      const deposit    = Number(bikeLoanDto.deposit);
      const principal  = bikePrice - deposit;

      if (bikePrice <= 0) {
        throw new BadRequestException(`Bike price is invalid (${bikePrice}). Please check the bike record or enter a price manually.`);
      }
      if (deposit <= 0) {
        throw new BadRequestException('Deposit must be greater than zero.');
      }
      if (principal <= 0) {
        throw new BadRequestException(`Deposit (${deposit.toLocaleString()}) must be less than bike price (${bikePrice.toLocaleString()}).`);
      }

      return await this.loansService.create({
        ...bikeLoanDto,
        principal_amount: principal,
        loan_type: 'bike',
        status: 'pending_approval',
        tenant_id: req.user?.tenantId,
        branch_id: req.user?.branchId,
      });
    } catch (error) {
      throw new BadRequestException(errorMessage(error, 'Bike loan creation failed'));
    }
  }

  // ==================== ADMIN-ONLY ENDPOINTS ====================

  @Post(':id/approve')
  @ApiOperation({
    summary: 'Approve or reject a loan (permission-based)',
    description:
      'Requires loan.approve permission (role or individual grant). ' +
      'Tenant isolation and pending-status checks are enforced in the service.',
  })
  @ApiParam({ name: 'id', example: 1, description: 'Loan ID' })
  @RequirePermission('loan.approve')
  @ApiResponse({ status: 200, description: 'Loan approval processed successfully' })
  @ApiResponse({ status: 403, description: 'Forbidden - loan.approve permission required' })
  @ApiResponse({ status: 404, description: 'Loan not found' })
  async approveLoan(
    @Param('id', ParseIntPipe) id: number,
    @Body() approvalDto: AdminApprovalDto,
    @Request() req: AuthRequest,
  ) {
    try {
      const user = req.user;
      // PermissionGuard + @RequirePermission('loan.approve') already enforced.
      // Service still enforces tenant isolation and valid status transitions.
      const result = await this.loansService.approveOrRejectLoan(id, approvalDto, user);
      // Phase 3 — Area 6: audit sensitive financial action (loan approval/rejection)
      try {
        await this.auditService.logAction({
          action:      approvalDto.action === 'approve' ? 'LOAN_APPROVED' : 'LOAN_REJECTED',
          tableName:   'loans',
          recordId:    id,
          user:        user?.username ?? user?.email ?? String(user?.id),
          description: approvalDto.action === 'approve'
            ? `Loan #${id} approved by ${user?.username ?? user?.id}`
            : `Loan #${id} rejected. Reason: ${approvalDto.reason ?? 'none'}`,
          tenantId:    user?.tenantId,
        });
      } catch (_) { /* non-fatal */ }
      return result;
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof BadRequestException) throw error;
      throw new BadRequestException(errorMessage(error, 'Loan approval failed'));
    }
  }

  @Post(':id/reverse')
  @ApiOperation({
    summary: 'Admin only: Reverse or correct a loan transaction',
    description: 'Allows administrators to reverse late fees or adjust loan terms per policy [2026-01-10]',
  })
  @ApiParam({ name: 'id', example: 1, description: 'Loan ID' })
  @SetMetadata('roles', ['admin'])
  @ApiResponse({ status: 200, description: 'Loan reversal processed successfully' })
  @ApiResponse({ status: 403, description: 'Forbidden - Admin role required' })
  @ApiResponse({ status: 404, description: 'Loan not found' })
  async reverseLoan(
    @Param('id', ParseIntPipe) id: number,
    @Body() reversalDto: AdminReversalDto,
    @Request() req: AuthRequest,
  ) {
    try {
      const user = req.user;
      assertAdmin(user, 'Policy [2026-01-10]: Only administrators can perform loan reversals');
      return await this.loansService.reverseOrAdjustLoan(id, reversalDto, user);
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof BadRequestException) throw error;
      throw new BadRequestException(errorMessage(error, 'Loan reversal failed'));
    }
  }

  @Put(':id')
  @ApiOperation({
    summary: 'Admin only: Update loan details',
    description: 'Only administrators can update loan information per policy [2026-01-10]',
  })
  @ApiParam({ name: 'id', example: 1, description: 'Loan ID' })
  @SetMetadata('roles', ['admin'])
  @ApiResponse({ status: 200, description: 'Loan updated successfully' })
  @ApiResponse({ status: 403, description: 'Forbidden - Admin role required' })
  async updateLoan(
    @Param('id', ParseIntPipe) id: number,
    @Body() updateDto: UpdateLoanDto,
    @Request() req: AuthRequest,
  ) {
    try {
      const user = req.user;
      assertAdmin(user, 'Policy [2026-01-10]: Only administrators can update loans');
      return await this.loansService.updateLoan(id, updateDto, user);
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof BadRequestException) throw error;
      throw new BadRequestException(errorMessage(error, 'Failed to update loan'));
    }
  }

  @Delete(':id')
  @ApiOperation({
    summary: 'Admin only: Delete a loan',
    description: 'Only administrators can delete loans per policy [2026-01-10]',
  })
  @ApiParam({ name: 'id', example: 1, description: 'Loan ID' })
  @SetMetadata('roles', ['admin'])
  @ApiResponse({ status: 200, description: 'Loan deleted successfully' })
  @ApiResponse({ status: 403, description: 'Forbidden - Admin role required' })
  async deleteLoan(
    @Param('id', ParseIntPipe) id: number,
    @Request() req: AuthRequest,
  ) {
    try {
      const user = req.user;
      assertAdmin(user, 'Policy [2026-01-10]: Only administrators can delete loans');
      return await this.loansService.hardDeleteLoan(id, user);
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof BadRequestException) throw error;
      throw new BadRequestException(errorMessage(error, 'Failed to delete loan'));
    }
  }

  @Patch(':id/status')
  @ApiOperation({
    summary: 'Admin only: Update loan status',
    description: 'Only administrators can change loan status per policy [2026-01-10]',
  })
  @ApiParam({ name: 'id', example: 1, description: 'Loan ID' })
  @SetMetadata('roles', ['admin'])
  @ApiResponse({ status: 200, description: 'Loan status updated successfully' })
  @ApiResponse({ status: 403, description: 'Forbidden - Admin role required' })
  async updateLoanStatus(
    @Param('id', ParseIntPipe) id: number,
    @Body('status') status: string,
    @Request() req: AuthRequest,
  ) {
    try {
      const user = req.user;
      assertAdmin(user, 'Policy [2026-01-10]: Only administrators can update loan status');
      return await this.loansService.updateLoanStatus(id, status, user);
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof BadRequestException) throw error;
      throw new BadRequestException(errorMessage(error, 'Failed to update loan status'));
    }
  }

  @Patch(':id/reschedule')
  @ApiOperation({
    summary: 'Safely reschedule a loan (preserves payment history)',
    description:
      'Corrects start date / regenerates schedule even when payments exist. ' +
      'Original payment IDs, receipts and cash-drawer links are preserved. ' +
      'Old schedule is versioned (superseded), not deleted.',
  })
  @RequirePermission('loan.reschedule')
  async rescheduleLoan(
    @Param('id', ParseIntPipe) id: number,
    @Body('startDate') startDate: string,
    @Body('reason') reason: string,
    @Request() req: AuthRequest,
  ) {
    if (!startDate) throw new BadRequestException('startDate is required');
    return await this.loansService.safeRestructureLoan(
      id,
      { startDate, reason: reason || 'Start date correction via reschedule', correctionType: 'RESCHEDULE' },
      req.user,
    );
  }

  @Patch(':id/backdate')
  @ApiOperation({
    summary: 'Backdate a loan and load its historical payment records',
    description:
      'For loans entered with today\'s date that have real payment history from months ago. ' +
      'Sets the real start date, regenerates the full schedule, marks already-paid installments, ' +
      'creates payment records for amounts already collected, and sets the correct current balance. ' +
      'Body: { startDate, newBalance, paidInstallments: [{installmentNumber, amountPaid, paidDate}] }',
  })
  @SetMetadata('roles', ['admin', 'manager'])
  async backdateLoan(
    @Param('id', ParseIntPipe) id: number,
    @Body('startDate') startDate: string,
    @Body('newBalance') newBalance: number,
    @Body('paidInstallments') paidInstallments: { installmentNumber: number; amountPaid: number; paidDate: string }[],
    @Request() req: AuthRequest,
  ) {
    assertRole(req.user, ['admin', 'manager'], 'Admin or manager access required');
    return await this.loansService.backdateLoan(
      id, startDate, paidInstallments ?? [], newBalance, req.user,
    );
  }

  // ==================== SAFE LOAN CORRECTION (preserves payment history) ====================

  @Patch(':id/edit-details')
  @ApiOperation({
    summary: 'Correct loan terms / schedule (SAFE — does not delete payments)',
    description:
      'Updates principal, term, rate, start date etc. Regenerates schedule via versioning. ' +
      'Original payment IDs, receipts, cash-drawer links and reversal history are preserved. ' +
      'Requires loan.correct_terms permission and a written reason.',
  })
  @ApiParam({ name: 'id', example: 1, description: 'Loan ID' })
  @RequirePermission('loan.correct_terms')
  @ApiResponse({ status: 200, description: 'Loan corrected; payments preserved' })
  async editLoanDetails(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: EditLoanDetailsDto & { reason?: string },
    @Request() req: AuthRequest,
  ) {
    try {
      return await this.loansService.safeRestructureLoan(
        id,
        {
          principalAmount: dto.principalAmount,
          termWeeks: dto.termWeeks,
          termMonths: dto.termMonths,
          weeklyAmount: dto.weeklyAmount,
          interestRate: dto.interestRate,
          startDate: dto.startDate,
          loanType: dto.loanType,
          reason: dto.reason || 'Loan terms correction',
          correctionType: 'TERMS',
        },
        req.user,
      );
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof BadRequestException) throw error;
      throw new BadRequestException(errorMessage(error, 'Failed to correct loan details'));
    }
  }

  @Patch(':id/correct-balance')
  @ApiOperation({
    summary: 'Audited balance correction (does not alter principal or payment history)',
    description: 'Requires loan.correct_balance permission and a written reason.',
  })
  @RequirePermission('loan.correct_balance')
  async correctBalance(
    @Param('id', ParseIntPipe) id: number,
    @Body('newBalance') newBalance: number,
    @Body('reason') reason: string,
    @Request() req: AuthRequest,
  ) {
    if (newBalance === undefined || newBalance === null) {
      throw new BadRequestException('newBalance is required');
    }
    return this.loansService.correctBalance(id, Number(newBalance), reason, req.user);
  }

  @Get(':id/correction-history')
  @ApiOperation({ summary: 'View loan correction / reschedule history' })
  @RequirePermission('loan.view_correction_history')
  async getCorrectionHistory(
    @Param('id', ParseIntPipe) id: number,
    @Request() req: AuthRequest,
  ) {
    const rows = await this.loansService['loansRepo'].manager.query(
      `SELECT id, correction_type, previous_snapshot, new_snapshot, reason,
              status, requested_by_id, approved_by_id, applied_at, schedule_version, created_at
         FROM loan_corrections
        WHERE loan_id = $1
          AND ($2::int IS NULL OR tenant_id = $2)
        ORDER BY created_at DESC
        LIMIT 50`,
      [id, req.user?.tenantId ?? null],
    );
    return { loanId: id, corrections: rows };
  }

  @Post('corrections/:correctionId/decide')
  @ApiOperation({
    summary: 'Approve or reject a pending loan correction (dual control)',
    description: 'Requires loan.approve_correction. Approver must differ from requester.',
  })
  @RequirePermission('loan.approve_correction')
  async decideCorrection(
    @Param('correctionId', ParseIntPipe) correctionId: number,
    @Body('decision') decision: 'APPROVE' | 'REJECT',
    @Body('reason') reason: string | undefined,
    @Request() req: AuthRequest,
  ) {
    if (decision !== 'APPROVE' && decision !== 'REJECT') {
      throw new BadRequestException('decision must be APPROVE or REJECT');
    }
    return this.loansService.decideCorrection(correctionId, decision, reason, req.user);
  }

  // ==================== REPORT ENDPOINTS ====================

  @Get('reports/summary')
  @ApiOperation({
    summary: 'Get loan portfolio summary',
    description: 'Returns summary statistics for the loan portfolio',
  })
  @SetMetadata('roles', ['admin', 'manager'])
  @ApiResponse({ status: 200, description: 'Summary retrieved successfully' })
  async getPortfolioSummary(@Request() req: AuthRequest) {
    try {
      assertRole(req.user, ['admin', 'manager'], 'Admin or manager access required');
      return await this.loansService.getPortfolioSummary(req.user);
    } catch (error) {
      throw new BadRequestException(errorMessage(error, 'Failed to generate portfolio summary'));
    }
  }

  @Get('reports/overdue')
  @ApiOperation({
    summary: 'Get overdue loans report',
    description: 'Returns list of overdue loans with details',
  })
  @SetMetadata('roles', ['admin', 'manager', 'agent'])
  @ApiResponse({ status: 200, description: 'Overdue report retrieved successfully' })
  async getOverdueLoansReport(@Request() req: AuthRequest) {
    try {
      return await this.loansService.getOverdueLoansReport(req?.user?.tenantId);
    } catch (error) {
      throw new BadRequestException(errorMessage(error, 'Failed to generate overdue report'));
    }
  }

  @Get('reports/audit/:loanId')
  @ApiOperation({
    summary: 'Get audit trail for a loan',
    description: 'Returns audit log for a specific loan (Policy [2026-01-10])',
  })
  @ApiParam({ name: 'loanId', example: 1, description: 'Loan ID' })
  @SetMetadata('roles', ['admin'])
  @ApiResponse({ status: 200, description: 'Audit trail retrieved successfully' })
  async getLoanAuditTrail(
    @Param('loanId', ParseIntPipe) loanId: number,
    @Request() req: AuthRequest,
  ) {
    try {
      const user = req.user;
      assertAdmin(user, 'Policy [2026-01-10]: Only administrators can view audit trails');
      return await this.loansService.getLoanAuditTrail(loanId);
    } catch (error) {
      if (error instanceof ForbiddenException) throw error;
      throw new BadRequestException(errorMessage(error, 'Failed to retrieve audit trail'));
    }
  }

  @Get(':id')
  @ApiParam({ name: 'id', example: 1 })
  @ApiOperation({ summary: 'Get loan details' })
  @ApiResponse({ status: 200, description: 'Loan details retrieved successfully' })
  @ApiResponse({ status: 404, description: 'Loan not found' })
  async findOne(@Param('id', ParseIntPipe) id: number, @Request() req: AuthRequest) {
    try {
      return await this.loansService.findOne(id, req.user?.tenantId);
    } catch (error) {
      throw new BadRequestException(errorMessage(error, 'Failed to fetch loan details'));
    }
  }
}