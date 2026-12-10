import { IsIn, IsString, IsNotEmpty, ValidateIf } from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { DocumentStatus } from '@prisma/client';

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
}
