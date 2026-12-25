import { IsIn, IsString, IsNotEmpty, ValidateIf } from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { DocumentStatus } from '@prisma/client';
import { HandymanDocumentResponseDto } from '@modules/handyman/dto';
import { IsReviewedUpdatedAt, REVIEWED_UPDATED_AT_DESCRIPTION } from './approve-handyman.dto';

export class ReviewDocumentDto {
  @ApiProperty({
    enum: ['APPROVED', 'REJECTED'],
    description: 'Document review status',
    example: 'APPROVED',
  })
  @IsIn([DocumentStatus.APPROVED, DocumentStatus.REJECTED], {
    message: 'Status must be APPROVED or REJECTED',
  })
  status: DocumentStatus;

  @ApiPropertyOptional({
    description: 'Reason for rejection (required if status is REJECTED)',
    example: 'Document is blurry and unreadable. Please re-upload a clear photo.',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @ValidateIf((o: ReviewDocumentDto) => o.status === DocumentStatus.REJECTED)
  @IsNotEmpty({ message: 'A reason is required when rejecting a document' })
  @IsString()
  rejectionReason?: string;

  @ApiPropertyOptional({
    description: REVIEWED_UPDATED_AT_DESCRIPTION,
    example: '2026-01-15T10:30:00.000Z',
  })
  @IsReviewedUpdatedAt()
  reviewedUpdatedAt?: string;
}

/** Response of a document review: the reviewed document plus the profile's new version. */
export class ReviewedDocumentResponseDto extends HandymanDocumentResponseDto {
  @ApiProperty({
    type: String,
    format: 'date-time',
    description:
      "The profile's version after this review. Send it as `reviewedUpdatedAt` on the next " +
      'review or decision for this profile.',
  })
  profileUpdatedAt: Date;
}
