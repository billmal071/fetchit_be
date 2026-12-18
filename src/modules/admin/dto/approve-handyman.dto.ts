import { applyDecorators } from '@nestjs/common';
import { IsDateString, IsNotEmpty, Matches } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/** Shared by the approve, reject and document-review requests. */
export const REVIEWED_UPDATED_AT_DESCRIPTION =
  'The `updatedAt` of the handyman profile as returned when the admin loaded it for review. ' +
  'REQUIRED (ISO-8601 with timezone): every decision is bound to the submission the admin saw. ' +
  'If the profile has changed since (e.g. it was rejected and resubmitted), the decision is ' +
  'refused with 409 instead of being applied to a submission the admin never saw; a missing or ' +
  'invalid value is refused with 400.';

/**
 * Required, ISO-8601 and carrying an explicit timezone (`Z` or `+hh:mm`): a
 * zone-less timestamp would be read in the server's zone and never match.
 */
export const IsReviewedUpdatedAt = (): PropertyDecorator =>
  applyDecorators(
    IsNotEmpty(),
    IsDateString({ strict: true }),
    Matches(/(Z|[+-]\d{2}:?\d{2})$/i, {
      message: 'reviewedUpdatedAt must include a timezone (e.g. 2026-01-15T10:30:00.000Z)',
    }),
  );

export class ApproveHandymanDto {
  @ApiProperty({
    description: REVIEWED_UPDATED_AT_DESCRIPTION,
    example: '2026-01-15T10:30:00.000Z',
  })
  @IsReviewedUpdatedAt()
  reviewedUpdatedAt: string;
}
