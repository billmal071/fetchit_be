import { Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { AdminPermission, ApiErrorResponses, CurrentUser, Roles } from '@/common/decorators';
import { IRequestUser } from '@common/interfaces';
import { ParseUUIDPipe } from '@common/pipes';
import {
  AdminRoleInfo,
  AdminTeamMember,
  AdminTeamService,
  IAdminAccess,
} from './admin-team.service';
import { AddTeamMemberDto, ChangeAdminRoleDto } from './dto';

@ApiTags('Admin - Team')
@Controller('admin')
@Roles(UserRole.ADMIN)
@ApiBearerAuth()
@ApiErrorResponses()
export class AdminTeamController {
  constructor(private readonly service: AdminTeamService) {}

  @Get('access')
  @ApiOperation({
    summary: 'What the signed-in admin may do',
    description: 'Open to every admin, so the admin UI can hide what they cannot use.',
  })
  access(@CurrentUser() user: IRequestUser): { data: IAdminAccess } {
    return { data: this.service.access(user) };
  }

  @Get('team')
  @AdminPermission('team.manage')
  @ApiOperation({ summary: 'Every admin and the roles they can have' })
  async list(): Promise<{ data: { members: AdminTeamMember[]; roles: AdminRoleInfo[] } }> {
    return { data: { members: await this.service.list(), roles: this.service.roles() } };
  }

  @Post('team')
  @AdminPermission('team.manage')
  @ApiOperation({
    summary: 'Make an existing account an admin',
    description:
      '404 when no account uses the email. 409 when the account is not active and verified, is ' +
      'already an admin, or is used as a handyman, a shopper or for work in progress.',
  })
  async add(
    @CurrentUser() user: IRequestUser,
    @Body() dto: AddTeamMemberDto,
  ): Promise<{ data: AdminTeamMember; message: string }> {
    return { data: await this.service.add(user.id, dto), message: 'Admin added' };
  }

  @Patch('team/:id/role')
  @AdminPermission('team.manage')
  @ApiOperation({ summary: 'Change an admin role (never your own)' })
  async changeRole(
    @CurrentUser() user: IRequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChangeAdminRoleDto,
  ): Promise<{ data: AdminTeamMember; message: string }> {
    const data = await this.service.changeRole(user.id, id, dto.adminRole);
    return { data, message: 'Admin role changed' };
  }

  @Delete('team/:id')
  @AdminPermission('team.manage')
  @ApiOperation({ summary: 'Take admin access away (never your own)' })
  async remove(
    @CurrentUser() user: IRequestUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ data: null; message: string }> {
    await this.service.remove(user.id, id);
    return { data: null, message: 'Admin removed' };
  }
}
