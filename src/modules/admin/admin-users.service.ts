import { Injectable } from '@nestjs/common';
import { OrderState, Prisma, ServiceRequestStatus, UserRole, UserStatus } from '@prisma/client';
import { PrismaService } from '@/database/prisma.service';
import { AUDIT_ACTIONS } from '@common/constants';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@common/exceptions/base.exception';
import { IPaginatedResult } from '@common/interfaces';
import { AuditService } from '@common/services/audit.service';
import { createPaginationMeta } from '@common/utils/pagination.util';
import { AdminUsersQueryDto, ChangeUserRoleDto } from './dto';

const FINISHED_JOB = [ServiceRequestStatus.COMPLETED, ServiceRequestStatus.CANCELLED];
const FINISHED_ORDER = [OrderState.COMPLETED, OrderState.CANCELLED];

/** Never `password`, `refreshToken` or `googleId`. */
const USER_SELECT = {
  id: true,
  username: true,
  email: true,
  phone: true,
  avatar: true,
  role: true,
  adminRole: true,
  status: true,
  emailVerified: true,
  provider: true,
  onboardedAt: true,
  lastLoginAt: true,
  createdAt: true,
  deletedAt: true,
} satisfies Prisma.UserSelect;

export type AdminUserSummary = Prisma.UserGetPayload<{ select: typeof USER_SELECT }>;

const DETAIL_SELECT = {
  ...USER_SELECT,
  handymanProfile: {
    select: {
      id: true,
      verificationStatus: true,
      location: true,
      yearsOfExperience: true,
      _count: { select: { assignedRequests: true, applications: true } },
    },
  },
  shopperProfile: {
    select: {
      id: true,
      accountState: true,
      displayName: true,
      isOnline: true,
      completedOrders: true,
      _count: { select: { offers: true, orders: true } },
    },
  },
  _count: {
    select: {
      customerServiceRequests: true,
      shoppingRequests: true,
      shopperOrdersAsCustomer: true,
    },
  },
} satisfies Prisma.UserSelect;

export type AdminUserDetail = Prisma.UserGetPayload<{ select: typeof DETAIL_SELECT }> & {
  /** Jobs, lists and orders still in progress. The role can't change while there are any. */
  openWork: number;
};

type Tx = Prisma.TransactionClient;

/** Work that would be left stranded if this account changed role or closed. */
export async function countOpenWork(tx: Tx, userId: string): Promise<number> {
  const now = new Date();
  const jobs = await tx.serviceRequest.count({
    where: {
      status: { notIn: FINISHED_JOB },
      OR: [{ customerId: userId }, { assignedHandyman: { userId } }],
    },
  });
  // Expiry is lazy, so an OPEN request can already be dead: it only counts while it can still
  // get offers or holds one that can be accepted.
  const lists = await tx.shoppingRequest.count({
    where: {
      customerId: userId,
      status: 'OPEN',
      OR: [
        { offerDeadline: { gt: now } },
        { offers: { some: { state: 'PENDING', expiresAt: { gt: now } } } },
      ],
    },
  });
  const orders = await tx.shopperOrder.count({
    where: {
      state: { notIn: FINISHED_ORDER },
      OR: [{ customerId: userId }, { shopperProfile: { userId } }],
    },
  });
  return jobs + lists + orders;
}

export const revokeSessions = (tx: Tx, userId: string): Promise<Prisma.BatchPayload> =>
  tx.refreshSession.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });

/**
 * Accounts as an admin manages them. Every change is written with its audit row in one
 * transaction. Admin accounts are out of reach here: they are managed through /admin/team.
 */
@Injectable()
export class AdminUsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  async list(query: AdminUsersQueryDto): Promise<IPaginatedResult<AdminUserSummary>> {
    const { page = 1, limit = 10, q, role, status } = query;
    const where: Prisma.UserWhereInput = {
      deletedAt: status === 'CLOSED' ? { not: null } : null,
      ...(role && { role }),
      ...(status && status !== 'CLOSED' && { status }),
      ...(q && {
        OR: [
          { username: { contains: q, mode: 'insensitive' } },
          { email: { contains: q, mode: 'insensitive' } },
          { phone: { contains: q } },
        ],
      }),
    };
    const [data, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: USER_SELECT,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: query.skip,
        take: limit,
      }),
      this.prisma.user.count({ where }),
    ]);
    return { data, meta: createPaginationMeta(page, limit, total) };
  }

  async get(id: string): Promise<AdminUserDetail> {
    const [user, openWork] = await Promise.all([
      this.prisma.user.findUnique({ where: { id }, select: DETAIL_SELECT }),
      countOpenWork(this.prisma, id),
    ]);
    if (!user) throw new NotFoundException('User');
    return { ...user, openWork };
  }

  /** Signs the user out everywhere and stops them signing in. Their open work stays. */
  async suspend(adminId: string, id: string, reason: string): Promise<AdminUserDetail> {
    await this.change(adminId, id, AUDIT_ACTIONS.USER_SUSPEND, { reason }, async (tx, user) => {
      if (user.deletedAt) throw new ConflictException('This account is closed');
      if (user.status === UserStatus.SUSPENDED) {
        throw new ConflictException('This account is already suspended');
      }
      await tx.user.update({ where: { id }, data: { status: UserStatus.SUSPENDED } });
      await this.goOffline(tx, id);
      await revokeSessions(tx, id);
    });
    return this.get(id);
  }

  async reactivate(adminId: string, id: string): Promise<AdminUserDetail> {
    await this.change(adminId, id, AUDIT_ACTIONS.USER_REACTIVATE, {}, async (tx, user) => {
      if (user.status !== UserStatus.SUSPENDED && user.status !== UserStatus.INACTIVE) {
        throw new ConflictException('This account is not suspended');
      }
      // Someone suspended before verifying their email still has to verify it.
      const status = user.emailVerified ? UserStatus.ACTIVE : UserStatus.PENDING;
      await tx.user.update({ where: { id }, data: { status } });
    });
    return this.get(id);
  }

  async changeRole(adminId: string, id: string, dto: ChangeUserRoleDto): Promise<AdminUserDetail> {
    const details: Record<string, string> = { to: dto.role };
    await this.change(adminId, id, AUDIT_ACTIONS.USER_ROLE_CHANGE, details, async (tx, user) => {
      if (user.deletedAt) throw new ConflictException('This account is closed');
      if (user.role === dto.role) throw new ConflictException('This account already has that role');
      await this.refuseOpenWork(tx, id);
      details.from = user.role;
      await tx.user.update({ where: { id }, data: { role: dto.role, onboardedAt: new Date() } });
      await this.goOffline(tx, id);
    });
    return this.get(id);
  }

  /** Soft delete: the records stay and `restore` undoes it. */
  async close(adminId: string, id: string, reason: string): Promise<AdminUserDetail> {
    await this.change(adminId, id, AUDIT_ACTIONS.USER_DELETE, { reason }, async (tx, user) => {
      if (user.deletedAt) throw new ConflictException('This account is already closed');
      await this.refuseOpenWork(tx, id);
      await tx.user.update({ where: { id }, data: { deletedAt: new Date() } });
      await this.goOffline(tx, id);
      await revokeSessions(tx, id);
    });
    return this.get(id);
  }

  async restore(adminId: string, id: string): Promise<AdminUserDetail> {
    await this.change(adminId, id, AUDIT_ACTIONS.USER_RESTORE, {}, async (tx, user) => {
      if (!user.deletedAt) throw new ConflictException('This account is not closed');
      await tx.user.update({ where: { id }, data: { deletedAt: null } });
    });
    return this.get(id);
  }

  private async goOffline(tx: Tx, userId: string): Promise<void> {
    await tx.shopperProfile.updateMany({ where: { userId }, data: { isOnline: false } });
  }

  private async refuseOpenWork(tx: Tx, id: string): Promise<void> {
    const open = await countOpenWork(tx, id);
    if (open > 0) {
      throw new ConflictException(
        `This account still has work in progress (${open}). Finish or cancel it first.`,
      );
    }
  }

  /** Locks the account, checks it may be managed here, applies the change and audits it. */
  private async change(
    adminId: string,
    id: string,
    action: string,
    details: Record<string, string>,
    apply: (tx: Tx, user: AdminUserSummary) => Promise<void>,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${id} FOR UPDATE`;
      const user = await tx.user.findUnique({ where: { id }, select: USER_SELECT });
      if (!user) throw new NotFoundException('User');
      if (user.role === UserRole.ADMIN) {
        throw new ForbiddenException('Admin accounts are managed on the admin team page');
      }
      await apply(tx, user);
      await this.auditService.log(
        { userId: adminId, action, entity: 'User', entityId: id, details },
        tx,
      );
    });
  }
}
