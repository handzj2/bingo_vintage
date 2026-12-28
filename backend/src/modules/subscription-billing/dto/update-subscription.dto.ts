import {
  IsInt,
  IsNumber,
  IsString,
  IsOptional,
  IsArray,
  IsIn,
  Min,
  Max,
  Length,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  SubscriptionFrequency,
  SubscriptionStatus,
} from '../entities/organisation-subscription.entity';

/** Statuses allowed via administrative update of future terms. */
export type UpdateSubscriptionStatus = Extract<
  SubscriptionStatus,
  'DRAFT' | 'ACTIVE' | 'CANCELLED' | 'EXPIRED'
>;

export class UpdateSubscriptionDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Type(() => Number)
  amount?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(3, 8)
  currency?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsIn(['MONTHLY', 'QUARTERLY', 'SEMI_ANNUAL', 'ANNUAL', 'CUSTOM'])
  frequency?: SubscriptionFrequency;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  customPeriodDays?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(31)
  @Type(() => Number)
  recurringDueDay?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Type(() => Number)
  gracePeriodDays?: number;

  @ApiPropertyOptional()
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

  @ApiPropertyOptional({ enum: ['DRAFT', 'ACTIVE', 'CANCELLED', 'EXPIRED'] })
  @IsOptional()
  @IsIn(['DRAFT', 'ACTIVE', 'CANCELLED', 'EXPIRED'])
  status?: UpdateSubscriptionStatus;

  @ApiPropertyOptional({ description: 'Reason for the change (audited)' })
  @IsOptional()
  @IsString()
  reason?: string;
}
