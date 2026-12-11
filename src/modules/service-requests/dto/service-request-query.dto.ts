import { IsOptional, IsEnum, IsString } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { PaginationDto } from '@common/dto/pagination.dto';
import { ServiceRequestStatus } from '@prisma/client';

export class ServiceRequestQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    description: 'Field to sort by (unknown values fall back to createdAt)',
    enum: ['createdAt', 'updatedAt', 'title', 'status', 'budgetMin', 'budgetMax'],
  })
  @IsString()
  @IsOptional()
  sortBy?: string;

  @ApiPropertyOptional({
    enum: ServiceRequestStatus,
    description: 'Filter by status',
    example: 'OPEN',
  })
  @IsOptional()
  @IsEnum(ServiceRequestStatus)
  status?: ServiceRequestStatus;
}
