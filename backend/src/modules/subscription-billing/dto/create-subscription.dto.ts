import {
  IsInt,
  IsNumber,
  IsString,
  IsOptional,
  IsArray,
  IsIn,
  Min,
  Max,
  IsDateString,
  Length,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  SubscriptionFrequency,
  SubscriptionStatus,
} from '../entities/organisation-subscription.entity';

/** Statuses allowed at creation time only. */
export type CreateSubscriptionStatus = Extract<
  SubscriptionStatus,
  'DRAFT' | 'PENDING_ACTIVATION' | 'ACTIVE'
>;

export class CreateSubscriptionDto {
  @ApiProperty()
  @IsInt()
  @Type(() => Number)
  tenantId: number;

  @ApiProperty({ example: 150000 })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Type(() => Number)
  amount: number;

  @ApiPropertyOptional({ default: 'UGX' })
  @IsOptional()
  @IsString()
  @Length(3, 8)
  currency?: string;

  @ApiProperty({ enum: ['MONTHLY', 'QUARTERLY', 'SEMI_ANNUAL', 'ANNUAL', 'CUSTOM'] })
  @IsIn(['MONTHLY', 'QUARTERLY', 'SEMI_ANNUAL', 'ANNUAL', 'CUSTOM'])
  frequency: SubscriptionFrequency;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  customPeriodDays?: number;

  @ApiProperty({ example: '2026-01-01' })
  @IsDateString()
  startDate: string;

  @ApiProperty({ example: '2026-01-12' })
  @IsDateString()
  firstDueDate: string;

  @ApiProperty({ example: 12, description: 'Day of month 1–31' })
  @IsInt()
  @Min(1)
  @Max(31)
  @Type(() => Number)
  recurringDueDay: number;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Type(() => Number)
  gracePeriodDays?: number;

  @ApiPropertyOptional({ example: [7, 3, 1, 0] })
  @IsOptional()
  @IsArray()
  reminderOffsets?: number[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsArray()
  paymentMethods?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  agreementRef?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  notes?: string;

  @ApiPropertyOptional({ enum: ['DRAFT', 'ACTIVE', 'PENDING_ACTIVATION'] })
  @IsOptional()
  @IsIn(['DRAFT', 'ACTIVE', 'PENDING_ACTIVATION'])
  status?: CreateSubscriptionStatus;
}
