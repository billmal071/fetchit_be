import { IsDateString, IsOptional } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

/** Shared by the approve, reject and document-review requests. */
export const REVIEWED_UPDATED_AT_DESCRIPTION =
  'The `updatedAt` of the handyman profile as returned when the admin loaded it for review. ' +
  'If the profile has changed since (e.g. it was rejected and resubmitted), the decision is ' +
  'refused with 409 instead of being applied to a submission the admin never saw.';

export class ApproveHandymanDto {
  @ApiPropertyOptional({
    description: REVIEWED_UPDATED_AT_DESCRIPTION,
    example: '2026-01-15T10:30:00.000Z',
  })
  @IsOptional()
  @IsDateString()
  reviewedUpdatedAt?: string;
}
