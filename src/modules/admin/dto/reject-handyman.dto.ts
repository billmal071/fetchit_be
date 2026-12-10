import { IsString, IsNotEmpty, IsOptional, IsDateString } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { REVIEWED_UPDATED_AT_DESCRIPTION } from './approve-handyman.dto';

export class RejectHandymanDto {
  @ApiProperty({
    description: 'Reason for rejection',
    example: 'Submitted documents are expired. Please upload valid identification.',
  })
  @IsString()
  @IsNotEmpty()
  reason: string;

  @ApiPropertyOptional({
    description: REVIEWED_UPDATED_AT_DESCRIPTION,
    example: '2026-01-15T10:30:00.000Z',
  })
  @IsOptional()
  @IsDateString()
  reviewedUpdatedAt?: string;
}
