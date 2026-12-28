import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsIn, IsInt, IsString, IsUUID, Length, Min } from 'class-validator';

export const ANNOUNCEMENT_ROLES = ['admin', 'manager', 'cashier', 'loan_officer'];

export class PublishAnnouncementDto {
  @IsString() @Length(3, 200) title: string;
  @IsString() @Length(3, 4000) body: string;
  @IsIn(['info', 'warning', 'danger']) severity: 'info' | 'warning' | 'danger';

  @IsArray() @ArrayNotEmpty() @ArrayMaxSize(1000) @IsInt({ each: true }) @Min(1, { each: true })
  tenantIds: number[];

  /** Empty means every active user. */
  @IsArray() @IsIn(ANNOUNCEMENT_ROLES, { each: true })
  roles: string[];

  /** Made once per composed message, so a double click or retry publishes once. */
  @IsUUID() requestKey: string;
}
