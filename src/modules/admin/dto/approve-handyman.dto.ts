import { applyDecorators } from '@nestjs/common';
import { IsDateString, IsNotEmpty, Matches, ValidateBy } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/** Shared by the approve, reject and document-review requests. */
export const REVIEWED_UPDATED_AT_DESCRIPTION =
  'The `updatedAt` of the handyman profile as returned when the admin loaded it for review. ' +
  'REQUIRED (ISO-8601 with timezone): every decision is bound to the submission the admin saw. ' +
  'If the profile has changed since (e.g. it was rejected and resubmitted), the decision is ' +
  'refused with 409 instead of being applied to a submission the admin never saw; a missing or ' +
  'invalid value is refused with 400.';

const ISO_PARTS =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * True only for a real instant: parseable, and every calendar/clock field
 * survives a round trip (so 2026-02-30 and 24:00 are refused, not rolled over).
 */
export function isRealIsoTimestamp(value: unknown): boolean {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return false;
  const m = ISO_PARTS.exec(value);
  if (!m) return false;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? '0'].map(Number);
  if (h > 23 || mi > 59 || s > 59) return false;
  const day = new Date(Date.UTC(y, mo - 1, d));
  return day.getUTCFullYear() === y && day.getUTCMonth() === mo - 1 && day.getUTCDate() === d;
}

/**
 * Required, ISO-8601 and carrying an explicit timezone (`Z` or `+hh:mm`): a
 * zone-less timestamp would be read in the server's zone and never match.
 */
export const IsReviewedUpdatedAt = (): PropertyDecorator =>
  applyDecorators(
    IsNotEmpty(),
    IsDateString({ strict: true }),
    ValidateBy({
      name: 'isRealIsoTimestamp',
      validator: {
        validate: isRealIsoTimestamp,
        defaultMessage: () => 'reviewedUpdatedAt must be a real calendar date and time',
      },
    }),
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
