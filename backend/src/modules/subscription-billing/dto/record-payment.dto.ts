import {
  IsInt,
  IsNumber,
  IsString,
  IsOptional,
  IsIn,
  Min,
  IsDateString,
  Length,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class RecordSubscriptionPaymentDto {
  @ApiProperty()
  @IsInt()
  @Type(() => Number)
  tenantId: number;

  @ApiPropertyOptional({ description: 'Defaults to active subscription for tenant' })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  subscriptionId?: number;

  @ApiPropertyOptional({ description: 'Allocate to specific invoice; otherwise FIFO open invoices' })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  invoiceId?: number;

  @ApiProperty()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Type(() => Number)
  amount: number;

  @ApiPropertyOptional({ default: 'UGX' })
  @IsOptional()
  @IsString()
  @Length(3, 8)
  currency?: string;

  @ApiProperty({ example: '2026-01-12' })
  @IsDateString()
  paymentDate: string;

  @ApiProperty({ enum: ['MOBILE_MONEY', 'BANK_TRANSFER', 'CASH', 'OTHER'] })
  @IsIn(['MOBILE_MONEY', 'BANK_TRANSFER', 'CASH', 'OTHER'])
  method: 'MOBILE_MONEY' | 'BANK_TRANSFER' | 'CASH' | 'OTHER';

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(1, 128)
  transactionRef?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  receiptRef?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  notes?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  idempotencyKey?: string;
}

export class ReversePaymentDto {
  @ApiProperty()
  @IsString()
  @Length(3, 500)
  reason: string;
}


/** Super Admin only: correct reference fields — does not change amount or allocations. */
export class UpdateSubscriptionPaymentMetaDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(1, 128)
  transactionRef?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(1, 128)
  receiptRef?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(0, 2000)
  notes?: string;

  @ApiPropertyOptional({ example: '2026-01-12' })
  @IsOptional()
  @IsDateString()
  paymentDate?: string;

  @ApiProperty({ description: 'Why this correction is being made' })
  @IsString()
  @Length(3, 500)
  reason: string;
}
