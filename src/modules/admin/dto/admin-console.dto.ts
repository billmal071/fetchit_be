import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import {
  AdminRole,
  OrderState,
  ServiceRequestStatus,
  ShoppingRequestStatus,
  UserRole,
  UserStatus,
  VerificationStatus,
  WaitlistRole,
} from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { PaginationDto } from '@common/dto/pagination.dto';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** Page, limit and a text search. Lists are always newest first, so sortBy is ignored. */
export class AdminListQueryDto extends PaginationDto {
  @ApiPropertyOptional({ description: 'Text to search for', maxLength: 100 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  q?: string;
}

/** CLOSED is not a stored status: it lists the soft-deleted accounts. */
export const USER_LIST_STATUSES = [...Object.values(UserStatus), 'CLOSED'] as const;
export type UserListStatus = (typeof USER_LIST_STATUSES)[number];

export class AdminUsersQueryDto extends AdminListQueryDto {
  @ApiPropertyOptional({ enum: UserRole })
  @IsOptional()
  @IsEnum(UserRole)
  role?: UserRole;

  @ApiPropertyOptional({ enum: USER_LIST_STATUSES })
  @IsOptional()
  @IsIn(USER_LIST_STATUSES)
  status?: UserListStatus;
}

export class HandymanVerificationQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    enum: VerificationStatus,
    default: VerificationStatus.DOCUMENTS_SUBMITTED,
    description: 'Which profiles to list. Defaults to the ones awaiting review.',
  })
  @IsOptional()
  @IsEnum(VerificationStatus)
  status?: VerificationStatus;
}

export class AdminJobsQueryDto extends AdminListQueryDto {
  @ApiPropertyOptional({ enum: ServiceRequestStatus })
  @IsOptional()
  @IsEnum(ServiceRequestStatus)
  status?: ServiceRequestStatus;

  @ApiPropertyOptional({ description: 'Only jobs this user posted or was hired for' })
  @IsOptional()
  @IsUUID()
  userId?: string;
}

export class AdminShoppingRequestsQueryDto extends AdminListQueryDto {
  @ApiPropertyOptional({ enum: ShoppingRequestStatus })
  @IsOptional()
  @IsEnum(ShoppingRequestStatus)
  status?: ShoppingRequestStatus;

  @ApiPropertyOptional({ description: 'Only requests this user made' })
  @IsOptional()
  @IsUUID()
  userId?: string;
}

export class AdminShoppingOrdersQueryDto extends AdminListQueryDto {
  @ApiPropertyOptional({ enum: OrderState })
  @IsOptional()
  @IsEnum(OrderState)
  state?: OrderState;

  @ApiPropertyOptional({ description: 'Only orders this user placed or shopped' })
  @IsOptional()
  @IsUUID()
  userId?: string;
}

export class AdminWaitlistQueryDto extends AdminListQueryDto {
  @ApiPropertyOptional({ enum: WaitlistRole })
  @IsOptional()
  @IsEnum(WaitlistRole)
  role?: WaitlistRole;
}

export class AdminAuditQueryDto extends AdminListQueryDto {
  @ApiPropertyOptional({ example: 'USER_SUSPEND' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  action?: string;

  @ApiPropertyOptional({
    description: 'ADMIN = only what current admins did, USER = only what everyone else did',
    enum: ['ADMIN', 'USER'],
  })
  @IsOptional()
  @IsIn(['ADMIN', 'USER'])
  actor?: 'ADMIN' | 'USER';
}

export const OVERVIEW_PERIODS = [7, 30, 90] as const;

export class AdminOverviewQueryDto {
  @ApiPropertyOptional({ enum: OVERVIEW_PERIODS, default: 30 })
  @IsOptional()
  @IsInt()
  @IsIn(OVERVIEW_PERIODS)
  days?: number = 30;
}

export class AdminReasonDto {
  @ApiProperty({ description: 'Why. Kept in the activity log.', maxLength: 500 })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason: string;
}

/** Roles an admin can give a normal account. ADMIN is only given through /admin/team. */
export const ASSIGNABLE_USER_ROLES = [
  UserRole.CUSTOMER,
  UserRole.HANDYMAN,
  UserRole.PERSONAL_SHOPPER,
] as const;

export class ChangeUserRoleDto {
  @ApiProperty({ enum: ASSIGNABLE_USER_ROLES })
  @IsIn(ASSIGNABLE_USER_ROLES)
  role: (typeof ASSIGNABLE_USER_ROLES)[number];
}

export class ChangeAdminRoleDto {
  @ApiProperty({ enum: AdminRole })
  @IsEnum(AdminRole)
  adminRole: AdminRole;
}

export class AddTeamMemberDto extends ChangeAdminRoleDto {
  @ApiProperty({ description: 'Email of an existing, verified Fetchit account' })
  @Transform(trim)
  @IsEmail()
  @MaxLength(255)
  email: string;
}

export class CreateCatalogueItemDto {
  @ApiProperty({ maxLength: 100 })
  @Transform(trim)
  @IsString()
  @Matches(/[a-z0-9]/i, { message: 'name must contain a letter or a number' })
  @MaxLength(100)
  name: string;

  @ApiPropertyOptional({ maxLength: 1000, description: 'Service categories and extra services' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  description?: string;

  @ApiPropertyOptional({ maxLength: 100, description: 'Service and shopping categories' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  icon?: string;

  @ApiPropertyOptional({ maxLength: 100, description: 'Markets' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  city?: string;

  @ApiPropertyOptional({ maxLength: 100, description: 'Markets' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  state?: string;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description: 'Extra services: whole NGN, null = no set fee',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  fee?: number | null;
}

export class UpdateCatalogueItemDto extends PartialType(CreateCatalogueItemDto) {
  @ApiPropertyOptional({ description: 'Inactive items stay on old records but cannot be picked' })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
