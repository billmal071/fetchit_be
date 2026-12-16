import { Injectable } from '@nestjs/common';
import { AdminRole, Prisma, UserRole, UserStatus } from '@prisma/client';
import { PrismaService } from '@/database/prisma.service';
import {
  ADMIN_ROLES,
  AdminPermissionKey,
  AUDIT_ACTIONS,
  IAdminRoleDefinition,
  permissionsFor,
} from '@common/constants';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@common/exceptions/base.exception';
import { IRequestUser } from '@common/interfaces';
import { AuditService } from '@common/services/audit.service';
import { countOpenWork, revokeSessions } from './admin-users.service';
import { AddTeamMemberDto } from './dto';
import { emailMatch } from '@common/utils';

const MEMBER_SELECT = {
  id: true,
  username: true,
  email: true,
  avatar: true,
  adminRole: true,
  status: true,
  lastLoginAt: true,
  createdAt: true,
} satisfies Prisma.UserSelect;

export type AdminTeamMember = Prisma.UserGetPayload<{ select: typeof MEMBER_SELECT }>;

export interface IAdminAccess {
  id: string;
  adminRole: AdminRole | null;
  permissions: readonly AdminPermissionKey[];
}

export type AdminRoleInfo = { role: AdminRole } & IAdminRoleDefinition;

type Tx = Prisma.TransactionClient;

/** Who is an admin and what each of them may do. */
@Injectable()
export class AdminTeamService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  access(user: IRequestUser): IAdminAccess {
    return {
      id: user.id,
      adminRole: user.adminRole ?? null,
      permissions: permissionsFor(user.adminRole),
    };
  }

  roles(): AdminRoleInfo[] {
    return Object.values(AdminRole).map((role) => ({ role, ...ADMIN_ROLES[role] }));
  }

  list(): Promise<AdminTeamMember[]> {
    return this.prisma.user.findMany({
      where: { role: UserRole.ADMIN, deletedAt: null },
      select: MEMBER_SELECT,
      orderBy: { createdAt: 'asc' },
    });
  }

  /**
   * Turns an existing account into an admin. Only a plain, idle customer account qualifies: an
   * admin loses the customer, handyman and shopper screens, so anyone with a working profile
   * needs a separate account.
   */
  add(adminId: string, dto: AddTeamMemberDto): Promise<AdminTeamMember> {
    return this.asSuperAdmin(adminId, async (tx) => {
      const user = await tx.user.findFirst({
        where: { email: emailMatch(dto.email), deletedAt: null },
        include: { handymanProfile: true, shopperProfile: true },
      });
      if (!user) throw new NotFoundException('Fetchit account with this email');
      if (user.role === UserRole.ADMIN) {
        throw new ConflictException('This account is already an admin');
      }
      if (!user.emailVerified || user.status !== UserStatus.ACTIVE) {
        throw new ConflictException('This account must be active with a verified email first');
      }
      if (user.handymanProfile || user.shopperProfile || (await countOpenWork(tx, user.id)) > 0) {
        throw new ConflictException(
          'This account is used by a handyman or shopper, or has work in progress. Use a separate account for admin work.',
        );
      }
      const member = await tx.user.update({
        where: { id: user.id },
        data: { role: UserRole.ADMIN, adminRole: dto.adminRole },
        select: MEMBER_SELECT,
      });
      await this.audit(tx, adminId, AUDIT_ACTIONS.ADMIN_ADDED, user.id, { to: dto.adminRole });
      return member;
    });
  }

  async changeRole(adminId: string, id: string, adminRole: AdminRole): Promise<AdminTeamMember> {
    if (adminId === id) throw new ForbiddenException('You cannot change your own admin role');
    return this.asSuperAdmin(adminId, async (tx) => {
      const member = await this.findMember(tx, id);
      if (member.adminRole === adminRole) return member;
      const updated = await tx.user.update({
        where: { id },
        data: { adminRole },
        select: MEMBER_SELECT,
      });
      await this.audit(tx, adminId, AUDIT_ACTIONS.ADMIN_ROLE_CHANGED, id, {
        from: member.adminRole ?? 'NONE',
        to: adminRole,
      });
      return updated;
    });
  }

  /** Takes admin access away. The account goes back to being a customer. */
  async remove(adminId: string, id: string): Promise<void> {
    if (adminId === id) throw new ForbiddenException('You cannot remove yourself');
    await this.asSuperAdmin(adminId, async (tx) => {
      const member = await this.findMember(tx, id);
      await tx.user.update({
        where: { id },
        data: { role: UserRole.CUSTOMER, adminRole: null },
      });
      await revokeSessions(tx, id);
      await this.audit(tx, adminId, AUDIT_ACTIONS.ADMIN_REMOVED, id, {
        from: member.adminRole ?? 'NONE',
      });
    });
  }

  private async findMember(tx: Tx, id: string): Promise<AdminTeamMember> {
    const member = await tx.user.findFirst({
      where: { id, role: UserRole.ADMIN, deletedAt: null },
      select: MEMBER_SELECT,
    });
    if (!member) throw new NotFoundException('Admin');
    return member;
  }

  /**
   * Runs `work` holding a lock on every super admin row, after checking the caller still is one.
   * Nobody can act on themselves, so two super admins removing each other at the same moment is
   * the only way to end up with none; the lock makes the second one fail.
   */
  private asSuperAdmin<T>(adminId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM users
        WHERE role = 'ADMIN' AND admin_role = 'SUPER_ADMIN' AND deleted_at IS NULL
        ORDER BY id
        FOR UPDATE`;
      if (!rows.some((row) => row.id === adminId)) {
        throw new ForbiddenException('Only a super admin can do this');
      }
      return work(tx);
    });
  }

  private audit(
    tx: Tx,
    userId: string,
    action: string,
    entityId: string,
    details: Record<string, string>,
  ): Promise<void> {
    return this.auditService.log({ userId, action, entity: 'User', entityId, details }, tx);
  }
}
