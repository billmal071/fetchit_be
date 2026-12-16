import { Controller, Get, Patch, Param, Body, Query } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiParam } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import type { HandymanProfile } from '@prisma/client';
import { AdminVerificationService } from './admin-verification.service';
import { HandymanVerificationQueryDto, RejectHandymanDto, ReviewDocumentDto } from './dto';
import { AdminPermission } from '@common/decorators/admin-permission.decorator';
import { Roles } from '@common/decorators/roles.decorator';
import { CurrentUser } from '@common/decorators/current-user.decorator';
import { ApiSuccessResponse, ApiPaginatedResponse, ApiErrorResponses } from '@/common/decorators';
import { HandymanProfileResponseDto, HandymanDocumentResponseDto } from '@modules/handyman/dto';
import { IRequestUser } from '@common/interfaces';
import type { IMeta, IDocumentWithSignedUrl } from '@common/interfaces';
import { SUCCESS_MESSAGES } from '@common/constants';

@ApiTags('Admin - Handyman Verification')
@Controller('admin/handyman-verification')
@Roles(UserRole.ADMIN)
@AdminPermission('verifications.manage')
@ApiBearerAuth()
export class AdminVerificationController {
  constructor(private readonly adminVerificationService: AdminVerificationService) {}

  @Get()
  @ApiOperation({
    summary: 'List handyman profiles by verification status',
    description:
      'Newest first. Without a status it lists the ones awaiting review (DOCUMENTS_SUBMITTED).',
  })
  @ApiPaginatedResponse(HandymanProfileResponseDto)
  @ApiErrorResponses()
  async getPendingHandymen(
    @Query() query: HandymanVerificationQueryDto,
  ): Promise<{ data: HandymanProfile[]; meta: IMeta }> {
    return this.adminVerificationService.getPendingHandymen(query);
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
  ): Promise<{ data: HandymanProfile; message: string }> {
    const data = await this.adminVerificationService.approveHandyman(id, user.id);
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
    const data = await this.adminVerificationService.rejectHandyman(id, user.id, dto);
    return { data, message: SUCCESS_MESSAGES.HANDYMAN_REJECTED };
  }

  @Patch(':id/documents/:docId/review')
  @ApiOperation({
    summary: 'Review a handyman document',
    description: 'Review an individual document, setting it to APPROVED or REJECTED.',
  })
  @ApiParam({ name: 'id', description: 'Handyman profile UUID' })
  @ApiParam({ name: 'docId', description: 'Document UUID' })
  @ApiSuccessResponse(HandymanDocumentResponseDto)
  @ApiErrorResponses()
  async reviewDocument(
    @Param('id') id: string,
    @Param('docId') docId: string,
    @Body() dto: ReviewDocumentDto,
    @CurrentUser() user: IRequestUser,
  ): Promise<{ data: IDocumentWithSignedUrl; message: string }> {
    const data = await this.adminVerificationService.reviewDocument(id, docId, user.id, dto);
    return { data, message: 'Document reviewed successfully' };
  }
}
