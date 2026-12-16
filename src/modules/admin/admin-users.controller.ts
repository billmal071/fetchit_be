import { Body, Controller, Get, Param, Patch, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { AdminPermission, ApiErrorResponses, CurrentUser, Roles } from '@/common/decorators';
import { IPaginatedResult, IRequestUser } from '@common/interfaces';
import { ParseUUIDPipe } from '@common/pipes';
import { AdminUserDetail, AdminUserSummary, AdminUsersService } from './admin-users.service';
import { AdminReasonDto, AdminUsersQueryDto, ChangeUserRoleDto } from './dto';

type Changed = { data: AdminUserDetail; message: string };

@ApiTags('Admin - Users')
@Controller('admin/users')
@Roles(UserRole.ADMIN)
@AdminPermission('users.manage')
@ApiBearerAuth()
@ApiErrorResponses()
export class AdminUsersController {
  constructor(private readonly service: AdminUsersService) {}

  @Get()
  @AdminPermission('users.view')
  @ApiOperation({
    summary: 'Search accounts',
    description:
      'Newest first. q matches username, email and phone. status=CLOSED lists closed accounts.',
  })
  list(@Query() query: AdminUsersQueryDto): Promise<IPaginatedResult<AdminUserSummary>> {
    return this.service.list(query);
  }

  @Get(':id')
  @AdminPermission('users.view')
  @ApiOperation({ summary: 'One account with its profiles and how much it has done' })
  async get(@Param('id', ParseUUIDPipe) id: string): Promise<{ data: AdminUserDetail }> {
    return { data: await this.service.get(id) };
  }

  @Patch(':id/suspend')
  @ApiOperation({ summary: 'Suspend an account and sign it out everywhere' })
  async suspend(
    @CurrentUser() admin: IRequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdminReasonDto,
  ): Promise<Changed> {
    const data = await this.service.suspend(admin.id, id, dto.reason);
    return { data, message: 'Account suspended' };
  }

  @Patch(':id/reactivate')
  @ApiOperation({ summary: 'Lift a suspension' })
  async reactivate(
    @CurrentUser() admin: IRequestUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<Changed> {
    return { data: await this.service.reactivate(admin.id, id), message: 'Account reactivated' };
  }

  @Patch(':id/role')
  @ApiOperation({
    summary: 'Change how an account uses Fetchit',
    description:
      '409 while the account has work in progress. ADMIN is only given through /admin/team.',
  })
  async changeRole(
    @CurrentUser() admin: IRequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChangeUserRoleDto,
  ): Promise<Changed> {
    return { data: await this.service.changeRole(admin.id, id, dto), message: 'Role changed' };
  }

  @Patch(':id/close')
  @ApiOperation({
    summary: 'Close an account (soft delete)',
    description: '409 while the account has work in progress. Undo with PATCH :id/restore.',
  })
  async close(
    @CurrentUser() admin: IRequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdminReasonDto,
  ): Promise<Changed> {
    return { data: await this.service.close(admin.id, id, dto.reason), message: 'Account closed' };
  }

  @Patch(':id/restore')
  @ApiOperation({ summary: 'Reopen a closed account' })
  async restore(
    @CurrentUser() admin: IRequestUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<Changed> {
    return { data: await this.service.restore(admin.id, id), message: 'Account reopened' };
  }
}
