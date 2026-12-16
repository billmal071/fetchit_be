import { Controller, Post, Get, Body, Query } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { WaitlistService } from './waitlist.service';
import { CreateWaitlistDto, WaitlistResponseDto, WaitlistAdminResponseDto } from './dto';
import {
  AdminPermission,
  Public,
  Roles,
  ApiCreatedSuccessResponse,
  ApiPaginatedResponse,
  ApiErrorResponses,
} from '@/common/decorators';
import { PaginationDto } from '@/common/dto/pagination.dto';
import { IPaginatedResult } from '@/common/interfaces';
import { UserRole } from '@/common/enums';

@ApiTags('Waitlist')
@Controller('waitlist')
export class WaitlistController {
  constructor(private readonly waitlistService: WaitlistService) {}

  @Get()
  @Roles(UserRole.ADMIN)
  @AdminPermission('waitlist.view')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get all waitlist entries (Admin only)',
    description: 'List all waitlist entries with pagination. Admin only.',
  })
  @ApiPaginatedResponse(WaitlistAdminResponseDto)
  @ApiErrorResponses()
  async findAll(
    @Query() paginationDto: PaginationDto,
  ): Promise<IPaginatedResult<WaitlistAdminResponseDto>> {
    return this.waitlistService.findAll(paginationDto);
  }

  @Post()
  @Public()
  @ApiOperation({
    summary: 'Join the waitlist',
    description: 'Join the waitlist. Role-specific fields required based on selected role.',
  })
  @ApiCreatedSuccessResponse(WaitlistResponseDto)
  @ApiErrorResponses()
  async create(
    @Body() createWaitlistDto: CreateWaitlistDto,
  ): Promise<{ data: WaitlistResponseDto; message: string }> {
    const waitlistEntry = await this.waitlistService.create(createWaitlistDto);
    return {
      data: waitlistEntry,
      message: 'Successfully joined the waitlist',
    };
  }
}
