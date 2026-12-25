import { BadRequestException, Controller, Get, Patch, Param, Body, Query } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiParam } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import type { HandymanProfile } from '@prisma/client';
import { AdminVerificationService } from './admin-verification.service';
import {
  ApproveHandymanDto,
  RejectHandymanDto,
  ReviewDocumentDto,
  ReviewedDocumentResponseDto,
} from './dto';
import { Roles } from '@common/decorators/roles.decorator';
import { CurrentUser } from '@common/decorators/current-user.decorator';
import { ApiSuccessResponse, ApiPaginatedResponse, ApiErrorResponses } from '@/common/decorators';
import { HandymanProfileResponseDto } from '@modules/handyman/dto';
import { PaginationDto } from '@common/dto/pagination.dto';
import { IRequestUser } from '@common/interfaces';
import type { IMeta, IDocumentWithSignedUrl } from '@common/interfaces';
import { SUCCESS_MESSAGES } from '@common/constants';

/**
 * The profile version the admin loaded, or undefined when the client did not
 * send one (still allowed during the admin-client rollout). The DTO already
 * rejects unreal timestamps; this is the backstop.
 */
export function parseReviewedAt(value: string | undefined): Date | undefined {
  if (value === undefined || (value as unknown) === null) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestException('reviewedUpdatedAt must be a valid ISO-8601 timestamp');
  }
  return date;
}

@ApiTags('Admin - Handyman Verification')
@Controller('admin/handyman-verification')
@Roles(UserRole.ADMIN)
@ApiBearerAuth()
export class AdminVerificationController {
  constructor(private readonly adminVerificationService: AdminVerificationService) {}

  @Get()
  @ApiOperation({
    summary: 'Get pending handyman verification requests',
    description: 'List handyman profiles with DOCUMENTS_SUBMITTED status, awaiting admin review.',
  })
  @ApiPaginatedResponse(HandymanProfileResponseDto)
  @ApiErrorResponses()
  async getPendingHandymen(
    @Query() pagination: PaginationDto,
  ): Promise<{ data: HandymanProfile[]; meta: IMeta }> {
    return this.adminVerificationService.getPendingHandymen(pagination);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Get handyman profile for review with documents',
    description: 'Get full handyman profile with documents for detailed review.',
  })
  @ApiParam({ name: 'id', description: 'Handyman profile UUID' })
  @ApiSuccessResponse(HandymanProfileResponseDto)
  @ApiErrorResponses()
  async getHandymanForReview(
    @CurrentUser() user: IRequestUser,
    @Param('id') id: string,
  ): Promise<{ data: HandymanProfile }> {
    const data = await this.adminVerificationService.getHandymanForReview(id, user.id);
    return { data };
  }

  @Patch(':id/approve')
  @ApiOperation({
    summary: 'Approve a handyman verification request',
    description: 'Approve a handyman. Transitions status to VERIFIED and sends notification email.',
  })
  @ApiParam({ name: 'id', description: 'Handyman profile UUID' })
  @ApiSuccessResponse(HandymanProfileResponseDto)
  @ApiErrorResponses()
  async approveHandyman(
    @Param('id') id: string,
    @CurrentUser() user: IRequestUser,
    @Body() dto: ApproveHandymanDto,
  ): Promise<{ data: HandymanProfile; message: string }> {
    const data = await this.adminVerificationService.approveHandyman(
      id,
      user.id,
      parseReviewedAt(dto.reviewedUpdatedAt),
    );
    return { data, message: SUCCESS_MESSAGES.HANDYMAN_APPROVED };
  }

  @Patch(':id/reject')
  @ApiOperation({
    summary: 'Reject a handyman verification request',
    description:
      'Reject a handyman with a reason. Transitions status to REJECTED. Handyman can resubmit.',
  })
  @ApiParam({ name: 'id', description: 'Handyman profile UUID' })
  @ApiSuccessResponse(HandymanProfileResponseDto)
  @ApiErrorResponses()
  async rejectHandyman(
    @Param('id') id: string,
    @Body() dto: RejectHandymanDto,
    @CurrentUser() user: IRequestUser,
  ): Promise<{ data: HandymanProfile; message: string }> {
    const data = await this.adminVerificationService.rejectHandyman(
      id,
      user.id,
      dto,
      parseReviewedAt(dto.reviewedUpdatedAt),
    );
    return { data, message: SUCCESS_MESSAGES.HANDYMAN_REJECTED };
  }

  @Patch(':id/documents/:docId/review')
  @ApiOperation({
    summary: 'Review a handyman document',
    description:
      'Review an individual document, setting it to APPROVED or REJECTED. Every review ' +
      "changes the profile's version: the response's `profileUpdatedAt` is the new value to " +
      'send as `reviewedUpdatedAt` on the next review or decision for this profile.',
  })
  @ApiParam({ name: 'id', description: 'Handyman profile UUID' })
  @ApiParam({ name: 'docId', description: 'Document UUID' })
  @ApiSuccessResponse(ReviewedDocumentResponseDto)
  @ApiErrorResponses()
  async reviewDocument(
    @Param('id') id: string,
    @Param('docId') docId: string,
    @Body() dto: ReviewDocumentDto,
    @CurrentUser() user: IRequestUser,
  ): Promise<{ data: IDocumentWithSignedUrl & { profileUpdatedAt: Date }; message: string }> {
    const data = await this.adminVerificationService.reviewDocument(id, docId, user.id, dto);
    return { data, message: 'Document reviewed successfully' };
  }
}
