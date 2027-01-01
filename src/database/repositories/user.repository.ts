import { Injectable } from '@nestjs/common';
import { AuthProvider, User, Prisma, UserStatus, UserRole } from '@prisma/client';
import { advanceTokensValidAfter } from '@/common/utils/tokens-valid-after.util';
import { PrismaService } from '../prisma.service';
import { USER_ROW_LOCK_TX_OPTIONS, lockUserRow } from '../user-row-lock';
import { GoogleLinkResult, IUserRepository } from './interfaces';

@Injectable()
export class UserRepository implements IUserRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(data: Prisma.UserCreateInput): Promise<User> {
    return this.prisma.user.create({ data });
  }

  async findById(id: string): Promise<User | null> {
    return this.prisma.user.findFirst({
      where: { id, deletedAt: null },
    });
  }

  async findByEmail(email: string): Promise<User | null> {
    return this.prisma.user.findFirst({
      where: { email, deletedAt: null },
    });
  }

  async findByUsername(username: string): Promise<User | null> {
    return this.prisma.user.findFirst({
      where: { username, deletedAt: null },
    });
  }

  async findByGoogleId(googleId: string): Promise<User | null> {
    return this.prisma.user.findFirst({
      where: { googleId, deletedAt: null },
    });
  }

  async linkGoogleAccount(
    userId: string,
    google: { googleId: string; email: string; avatar?: string },
  ): Promise<GoogleLinkResult> {
    return this.prisma.$transaction(async (tx): Promise<GoogleLinkResult> => {
      // Lock FIRST, then read: the caller's copy of the user may be stale. A
      // suspension or password login that got here first is seen below; one
      // that arrives later waits and then acts on the linked row.
      await lockUserRow(tx, userId);
      const current = await tx.user.findUnique({ where: { id: userId } });

      // The email is the only thing tying this account to the Google one.
      if (!current || current.deletedAt !== null || current.email !== google.email) {
        return { outcome: 'not_found' };
      }
      if (current.status === UserStatus.SUSPENDED || current.status === UserStatus.INACTIVE) {
        return { outcome: 'not_active' };
      }
      if (current.googleId === google.googleId) {
        // A concurrent callback for the same Google account linked it. Nothing
        // left to do, and the session it has just created must survive.
        return { outcome: 'already_linked', user: current };
      }
      if (current.googleId !== null || current.provider === AuthProvider.GOOGLE) {
        return { outcome: 'other_google_account' };
      }

      const emailUnproven = !current.emailVerified;
      if (emailUnproven) {
        // Sessions first: a refresh can still rotate one until it is revoked,
        // and the access token that gives out must fall behind the cutoff.
        await tx.refreshSession.updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        await advanceTokensValidAfter(tx, userId);
      }

      const user = await tx.user.update({
        where: { id: userId },
        data: {
          googleId: google.googleId,
          avatar: google.avatar || undefined,
          emailVerified: true, // Google verified it
          // Only PENDING and ACTIVE get this far. Bug #13: a never-verified
          // account is PENDING and nothing else would ever activate it.
          status: UserStatus.ACTIVE,
          ...(emailUnproven && { password: null, phone: null }),
        },
      });

      return { outcome: 'linked', user, credentialsCleared: emailUnproven };
    }, USER_ROW_LOCK_TX_OPTIONS);
  }

  async findAll(options?: {
    skip?: number;
    take?: number;
    orderBy?: Record<string, 'asc' | 'desc'> | Record<string, 'asc' | 'desc'>[];
  }): Promise<User[]> {
    return this.prisma.user.findMany({
      where: { deletedAt: null },
      skip: options?.skip,
      take: options?.take,
      orderBy: options?.orderBy,
    });
  }

  async findAllWithDeleted(options?: {
    skip?: number;
    take?: number;
    orderBy?: Record<string, 'asc' | 'desc'>;
  }): Promise<User[]> {
    return this.prisma.user.findMany({
      skip: options?.skip,
      take: options?.take,
      orderBy: options?.orderBy,
    });
  }

  async count(where?: Partial<User>): Promise<number> {
    return this.prisma.user.count({
      where: { ...where, deletedAt: null },
    });
  }

  async update(id: string, data: Prisma.UserUpdateInput): Promise<User> {
    return this.prisma.user.update({
      where: { id },
      data,
    });
  }

  async delete(id: string): Promise<void> {
    await this.prisma.user.delete({ where: { id } });
  }

  async softDelete(id: string): Promise<void> {
    await this.prisma.user.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  async restore(id: string): Promise<User> {
    return this.prisma.user.update({
      where: { id },
      data: { deletedAt: null },
    });
  }

  async updateLastLogin(id: string): Promise<void> {
    await this.prisma.user.update({
      where: { id },
      data: { lastLoginAt: new Date() },
    });
  }

  async updatePassword(id: string, hashedPassword: string): Promise<void> {
    await this.prisma.user.update({
      where: { id },
      data: { password: hashedPassword },
    });
  }

  async updateEmailVerified(id: string, verified: boolean): Promise<void> {
    await this.prisma.user.update({
      where: { id },
      data: {
        emailVerified: verified,
        status: verified ? UserStatus.ACTIVE : UserStatus.PENDING,
      },
    });
  }

  async updateRole(id: string, role: UserRole): Promise<User> {
    return this.prisma.user.update({
      where: { id },
      data: { role, onboardedAt: new Date() },
    });
  }

  async emailExists(email: string): Promise<boolean> {
    const user = await this.prisma.user.findFirst({
      where: { email, deletedAt: null },
      select: { id: true },
    });
    return !!user;
  }

  async usernameExists(username: string): Promise<boolean> {
    const user = await this.prisma.user.findFirst({
      where: { username, deletedAt: null },
      select: { id: true },
    });
    return !!user;
  }
}
