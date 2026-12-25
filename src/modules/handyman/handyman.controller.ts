import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiBody,
  ApiConsumes,
} from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import type { HandymanProfile, ServiceRequest, ServiceRequestApplication } from '@prisma/client';
import type { IDocumentWithSignedUrl } from '@common/interfaces';
import type { ApplicationWithServiceRequest } from '@/database/repositories';
import { HandymanService } from './handyman.service';
import {
  CompleteProfileDto,
  UpdateProfileDto,
  UploadDocumentFileDto,
  ApplyServiceRequestDto,
  HandymanServiceRequestQueryDto,
  HandymanProfileResponseDto,
  HandymanDocumentResponseDto,
  HandymanApplicationResponseDto,
} from './dto';
import { Roles } from '@common/decorators/roles.decorator';
import { CurrentUser } from '@common/decorators/current-user.decorator';
import {
  ApiSuccessResponse,
  ApiCreatedSuccessResponse,
  ApiPaginatedResponse,
  ApiErrorResponses,
} from '@/common/decorators';
import { ServiceRequestResponseDto, ApplicationResponseDto } from '@modules/service-requests/dto';
import { IRequestUser, IUploadedFile } from '@common/interfaces';
import type { IPaginatedResult } from '@common/interfaces';
import { PaginationDto } from '@common/dto/pagination.dto';
import { FEATURE_FLAGS, SUCCESS_MESSAGES } from '@common/constants';
import { RequireFeature } from '@modules/feature-flags/require-feature.decorator';

@ApiTags('Handyman')
@Controller('handyman')
@Roles(UserRole.HANDYMAN)
@ApiBearerAuth()
export class HandymanController {
  constructor(private readonly handymanService: HandymanService) {}

  @Get('dashboard')
  @ApiOperation({
    summary: 'Get handyman dashboard with stats',
    description: 'Returns verification status and counts of ongoing/completed service requests.',
  })
  @ApiErrorResponses()
  async getDashboard(@CurrentUser() user: IRequestUser): Promise<{
    data: { profile: HandymanProfile; stats: { ongoingCount: number; completedCount: number } };
  }> {
    const data = await this.handymanService.getDashboard(user.id);
    return { data };
  }

  @Get('profile')
  @ApiOperation({
    summary: 'Get handyman profile',
    description: 'Returns the handyman profile for the authenticated user.',
  })
  @ApiSuccessResponse(HandymanProfileResponseDto)
  @ApiErrorResponses()
  async getProfile(
    @CurrentUser() user: IRequestUser,
  ): Promise<{ data: HandymanProfile & { documents: IDocumentWithSignedUrl[] } }> {
    const data = await this.handymanService.getProfile(user.id);
    return { data };
  }

  @Post('profile/complete')
  @ApiOperation({
    summary: 'Complete handyman profile',
    description:
      'Step 1 of verification: fill in bio, location, hourly rate, and select service categories. Transitions status to PROFILE_COMPLETE.',
  })
  @ApiCreatedSuccessResponse(HandymanProfileResponseDto)
  @ApiErrorResponses()
  async completeProfile(
    @CurrentUser() user: IRequestUser,
    @Body() dto: CompleteProfileDto,
  ): Promise<{ data: HandymanProfile; message: string }> {
    const data = await this.handymanService.completeProfile(user.id, dto);
    return { data, message: SUCCESS_MESSAGES.PROFILE_COMPLETED };
  }

  @Patch('profile')
  @ApiOperation({
    summary: 'Update handyman profile',
    description:
      'Update profile fields. If categoryIds provided, replaces all existing categories.',
  })
  @ApiSuccessResponse(HandymanProfileResponseDto)
  @ApiErrorResponses()
  async updateProfile(
    @CurrentUser() user: IRequestUser,
    @Body() dto: UpdateProfileDto,
  ): Promise<{ data: HandymanProfile; message: string }> {
    const data = await this.handymanService.updateProfile(user.id, dto);
    return { data, message: SUCCESS_MESSAGES.PROFILE_UPDATED };
  }

  // Bug #16: a POST /handyman/documents endpoint used to accept any
  // client-supplied `fileUrl` and record it as a verification document with
  // no upload, no bytes to validate — a handyman could submit someone
  // else's ID, or a link to a malicious page an admin would later open
  // during review. Removed; POST /handyman/documents/upload below is the
  // only way to record a document, and it always has real file bytes.

  @Post('documents/upload')
  @UseInterceptors(FileInterceptor('file'))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Upload a verification document file',
    description:
      'Step 2 of verification: upload the document itself as multipart/form-data and record it in one call. ' +
      'Accepts PDF, JPEG, PNG and WebP, up to the size configured by STORAGE_MAX_FILE_SIZE ' +
      '(default 5 MB). Only allowed while the profile is UNVERIFIED, PROFILE_COMPLETE or REJECTED; ' +
      '403 while documents are under review or once VERIFIED. The declared filename and content type are ignored — the ' +
      'type is determined from the file bytes and the storage key is generated server-side.',
  })
  @ApiBody({ type: UploadDocumentFileDto })
  @ApiCreatedSuccessResponse(HandymanDocumentResponseDto)
  @ApiErrorResponses()
  async uploadDocumentFile(
    @CurrentUser() user: IRequestUser,
    @Body() dto: UploadDocumentFileDto,
    @UploadedFile() file: IUploadedFile | undefined,
  ): Promise<{ data: IDocumentWithSignedUrl; message: string }> {
    const data = await this.handymanService.uploadDocumentFile(user.id, dto.type, file);
    return { data, message: SUCCESS_MESSAGES.DOCUMENT_UPLOADED };
  }

  @Get('documents')
  @ApiOperation({
    summary: 'Get all uploaded documents',
    description: 'List all uploaded verification documents.',
  })
  @ApiSuccessResponse(HandymanDocumentResponseDto, true)
  @ApiErrorResponses()
  async getDocuments(
    @CurrentUser() user: IRequestUser,
  ): Promise<{ data: IDocumentWithSignedUrl[] }> {
    const data = await this.handymanService.getDocuments(user.id);
    return { data };
  }

  @Delete('documents/:id')
  @ApiOperation({
    summary: 'Delete a document',
    description:
      'Delete a document. Only allowed while the profile is UNVERIFIED, PROFILE_COMPLETE or REJECTED: ' +
      '403 while documents are under review (DOCUMENTS_SUBMITTED) or once VERIFIED. 404 for an unknown document.',
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiErrorResponses()
  async deleteDocument(
    @CurrentUser() user: IRequestUser,
    @Param('id') id: string,
  ): Promise<{ message: string }> {
    await this.handymanService.deleteDocument(user.id, id);
    return { message: SUCCESS_MESSAGES.DOCUMENT_DELETED };
  }

  @Post('documents/submit')
  @ApiOperation({
    summary: 'Submit documents for verification review',
    description:
      'Step 3 of verification: submit uploaded documents for admin review. Checked per required type (GOVERNMENT_ID, SELFIE): each needs at least one document on file that has not been rejected (400 listing the missing types otherwise). A rejected document blocks only when no other non-rejected document of its type exists; for such a type, upload a new document first. Transitions status from PROFILE_COMPLETE or REJECTED to DOCUMENTS_SUBMITTED. No request body needed.',
  })
  @ApiSuccessResponse(HandymanProfileResponseDto)
  @ApiErrorResponses()
  async submitDocuments(
    @CurrentUser() user: IRequestUser,
  ): Promise<{ data: HandymanProfile; message: string }> {
    const data = await this.handymanService.submitDocuments(user.id);
    return { data, message: SUCCESS_MESSAGES.DOCUMENTS_SUBMITTED };
  }

  @Get('service-requests')
  @ApiOperation({
    summary: 'Get assigned service requests',
    description: 'List assigned service requests with optional ongoing/completed filter.',
  })
  @ApiPaginatedResponse(ServiceRequestResponseDto)
  @ApiErrorResponses()
  async getServiceRequests(
    @CurrentUser() user: IRequestUser,
    @Query() query: HandymanServiceRequestQueryDto,
  ): Promise<IPaginatedResult<ServiceRequest>> {
    return this.handymanService.getServiceRequests(user.id, query);
  }

  @Get('service-requests/browse')
  @ApiOperation({
    summary: 'Browse open service requests (verified handymen only)',
    description: 'Browse open service requests available to apply to. Requires verified status.',
  })
  @ApiPaginatedResponse(ServiceRequestResponseDto)
  @ApiErrorResponses()
  async browseOpenRequests(
    @CurrentUser() user: IRequestUser,
    @Query() pagination: PaginationDto,
  ): Promise<IPaginatedResult<ServiceRequest>> {
    return this.handymanService.browseOpenRequests(user.id, pagination);
  }

  @Post('service-requests/:id/apply')
  @ApiOperation({
    summary: 'Apply to a service request',
    description:
      'Apply to an open service request. Requires verified status. One application per request.',
  })
  @ApiParam({ name: 'id', description: 'Service request UUID' })
  @ApiCreatedSuccessResponse(ApplicationResponseDto)
  @ApiErrorResponses()
  async applyToRequest(
    @CurrentUser() user: IRequestUser,
    @Param('id') id: string,
    @Body() dto: ApplyServiceRequestDto,
  ): Promise<{ data: ServiceRequestApplication; message: string }> {
    const data = await this.handymanService.applyToRequest(user.id, id, dto);
    return { data, message: SUCCESS_MESSAGES.APPLICATION_SUBMITTED };
  }

  @Get('applications')
  @ApiOperation({
    summary: 'Get all applications by this handyman',
    description:
      'List all your applications to service requests. Each application includes its service request (status, category, location, budget, restricted customer info).',
  })
  @ApiSuccessResponse(HandymanApplicationResponseDto, true)
  @ApiErrorResponses()
  async getApplications(
    @CurrentUser() user: IRequestUser,
  ): Promise<{ data: ApplicationWithServiceRequest[] }> {
    const data = await this.handymanService.getApplications(user.id);
    return { data };
  }

  @Delete('applications/:id')
  @RequireFeature(FEATURE_FLAGS.HANDYMAN_APPLICATION_FLOWS)
  @ApiOperation({
    summary: 'Withdraw a pending application',
    description: 'Withdraw your own application to a service request while it is still pending.',
  })
  @ApiParam({ name: 'id', description: 'Application UUID' })
  @ApiSuccessResponse(ApplicationResponseDto)
  @ApiErrorResponses()
  async withdrawApplication(
    @CurrentUser() user: IRequestUser,
    @Param('id') id: string,
  ): Promise<{ data: ServiceRequestApplication; message: string }> {
    const data = await this.handymanService.withdrawApplication(user.id, id);
    return { data, message: SUCCESS_MESSAGES.APPLICATION_WITHDRAWN };
  }

  @Patch('service-requests/:id/start')
  @ApiOperation({
    summary: 'Start an assigned service request',
    description: 'Mark an assigned service request as in-progress.',
  })
  @ApiParam({ name: 'id', description: 'Service request UUID' })
  @ApiSuccessResponse(ServiceRequestResponseDto)
  @ApiErrorResponses()
  async startRequest(
    @CurrentUser() user: IRequestUser,
    @Param('id') id: string,
  ): Promise<{ data: ServiceRequest; message: string }> {
    const data = await this.handymanService.startRequest(user.id, id);
    return { data, message: SUCCESS_MESSAGES.SERVICE_REQUEST_UPDATED };
  }

  @Patch('service-requests/:id/cancel')
  @RequireFeature(FEATURE_FLAGS.HANDYMAN_APPLICATION_FLOWS)
  @ApiOperation({
    summary: 'Cancel an assigned service request',
    description:
      'Back out of a service request while it is still ASSIGNED (not yet started). The ' +
      'request returns to OPEN for another handyman to pick up.',
  })
  @ApiParam({ name: 'id', description: 'Service request UUID' })
  @ApiSuccessResponse(ServiceRequestResponseDto)
  @ApiErrorResponses()
  async cancelAssignedRequest(
    @CurrentUser() user: IRequestUser,
    @Param('id') id: string,
  ): Promise<{ data: ServiceRequest; message: string }> {
    const data = await this.handymanService.cancelAssignedRequest(user.id, id);
    return { data, message: SUCCESS_MESSAGES.SERVICE_REQUEST_UNASSIGNED };
  }

  @Patch('service-requests/:id/complete')
  @ApiOperation({
    summary: 'Mark a service request as complete, pending customer confirmation',
    description:
      'Move an in-progress service request to AWAITING_CONFIRMATION. The customer must ' +
      'confirm before it is marked COMPLETED.',
  })
  @ApiParam({ name: 'id', description: 'Service request UUID' })
  @ApiSuccessResponse(ServiceRequestResponseDto)
  @ApiErrorResponses()
  async completeRequest(
    @CurrentUser() user: IRequestUser,
    @Param('id') id: string,
  ): Promise<{ data: ServiceRequest; message: string }> {
    const data = await this.handymanService.completeRequest(user.id, id);
    return { data, message: SUCCESS_MESSAGES.SERVICE_REQUEST_COMPLETION_SUBMITTED };
  }
}
