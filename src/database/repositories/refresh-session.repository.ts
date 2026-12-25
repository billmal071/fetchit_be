import { Injectable } from '@nestjs/common';
import { RefreshSession, UserStatus } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { USER_ROW_LOCK_TX_OPTIONS, lockUserRow } from '../user-row-lock';
import { IRefreshSessionRepository, LoginSessionResult } from './interfaces';

@Injectable()
export class RefreshSessionRepository implements IRefreshSessionRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(data: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<RefreshSession> {
    return this.prisma.refreshSession.create({
      data: {
        user: { connect: { id: data.userId } },
        tokenHash: data.tokenHash,
        expiresAt: data.expiresAt,
      },
    });
  }

  async createForLogin(
    data: { userId: string; tokenHash: string; expiresAt: Date },
    authenticatedPasswordHash: string,
  ): Promise<LoginSessionResult> {
    return this.prisma.$transaction(async (tx) => {
      // Same lock resetPasswordWithToken takes before changing the password.
      await lockUserRow(tx, data.userId);
      const current = await tx.user.findUnique({
        where: { id: data.userId },
        select: { password: true, status: true, emailVerified: true, deletedAt: true },
      });
      if (
        !current ||
        current.deletedAt !== null ||
        current.password !== authenticatedPasswordHash
      ) {
        return 'credentials_changed';
      }
      if (!current.emailVerified || current.status !== UserStatus.ACTIVE) {
        return 'not_active';
      }
      await tx.refreshSession.create({
        data: {
          user: { connect: { id: data.userId } },
          tokenHash: data.tokenHash,
          expiresAt: data.expiresAt,
        },
      });
      return 'created';
    }, USER_ROW_LOCK_TX_OPTIONS);
  }

  async findActiveByTokenHash(tokenHash: string): Promise<RefreshSession | null> {
    return this.prisma.refreshSession.findFirst({
      where: {
        tokenHash,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
    });
  }

  async revokeByTokenHash(tokenHash: string, userId: string): Promise<void> {
    await this.prisma.refreshSession.updateMany({
      where: { tokenHash, userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async revokeAllForUser(userId: string): Promise<void> {
    await this.prisma.refreshSession.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async rotate(
    id: string,
    expectedOldTokenHash: string,
    newTokenHash: string,
    newExpiresAt: Date,
  ): Promise<RefreshSession | null> {
    const { count } = await this.prisma.refreshSession.updateMany({
      where: { id, tokenHash: expectedOldTokenHash, revokedAt: null },
      data: { tokenHash: newTokenHash, expiresAt: newExpiresAt },
    });

    if (count === 0) {
      return null;
    }

    return this.prisma.refreshSession.findUniqueOrThrow({ where: { id } });
  }
}
