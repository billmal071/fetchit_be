import { Injectable } from '@nestjs/common';
import { PasswordReset, Prisma } from '@prisma/client';
import { BadRequestException } from '@/common/exceptions';
import { ERROR_MESSAGES } from '@/common/constants';
import { PrismaService } from '../prisma.service';
import { IPasswordResetRepository, PasswordResetWithUser } from './interfaces';

@Injectable()
export class PasswordResetRepository implements IPasswordResetRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(data: Prisma.PasswordResetCreateInput): Promise<PasswordReset> {
    return this.prisma.passwordReset.create({ data });
  }

  async findById(id: string): Promise<PasswordReset | null> {
    return this.prisma.passwordReset.findUnique({
      where: { id },
    });
  }

  async findByToken(token: string): Promise<PasswordReset | null> {
    return this.prisma.passwordReset.findUnique({
      where: { token },
    });
  }

  async findByTokenWithUser(token: string): Promise<PasswordResetWithUser | null> {
    return this.prisma.passwordReset.findUnique({
      where: { token },
      include: { user: true },
    });
  }

  async findValidByToken(token: string): Promise<PasswordReset | null> {
    return this.prisma.passwordReset.findFirst({
      where: {
        token,
        usedAt: null,
        expiresAt: {
          gt: new Date(),
        },
      },
    });
  }

  async findAll(options?: {
    skip?: number;
    take?: number;
    orderBy?: Record<string, 'asc' | 'desc'>;
  }): Promise<PasswordReset[]> {
    return this.prisma.passwordReset.findMany({
      skip: options?.skip,
      take: options?.take,
      orderBy: options?.orderBy,
    });
  }

  async count(where?: Partial<PasswordReset>): Promise<number> {
    return this.prisma.passwordReset.count({
      where,
    });
  }

  async update(id: string, data: Prisma.PasswordResetUpdateInput): Promise<PasswordReset> {
    return this.prisma.passwordReset.update({
      where: { id },
      data,
    });
  }

  async delete(id: string): Promise<void> {
    await this.prisma.passwordReset.delete({ where: { id } });
  }

  async markAsUsed(id: string): Promise<void> {
    await this.prisma.passwordReset.update({
      where: { id },
      data: { usedAt: new Date() },
    });
  }

  async invalidateUserTokens(userId: string): Promise<void> {
    await this.prisma.passwordReset.updateMany({
      where: { userId, usedAt: null },
      data: { usedAt: new Date() },
    });
  }

  async resetPasswordWithToken(
    tokenId: string,
    userId: string,
    hashedPassword: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // Atomic single-use consume: only one concurrent request can win.
      const consumed = await tx.passwordReset.updateMany({
        where: { id: tokenId, usedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() },
      });
      if (consumed.count === 0) {
        const row = await tx.passwordReset.findUnique({ where: { id: tokenId } });
        if (!row) throw new BadRequestException(ERROR_MESSAGES.TOKEN_INVALID);
        throw new BadRequestException(
          row.usedAt ? ERROR_MESSAGES.TOKEN_ALREADY_USED : ERROR_MESSAGES.TOKEN_EXPIRED,
        );
      }

      await tx.user.update({
        where: { id: userId },
        data: { password: hashedPassword },
      });

      // tokensValidAfter also kills already-issued access tokens. It must be
      // monotonic: a concurrent reset that sampled an older timestamp must not
      // move the cutoff backwards and resurrect tokens a newer reset rejected.
      const cutoff = new Date();
      await tx.user.updateMany({
        where: {
          id: userId,
          OR: [{ tokensValidAfter: null }, { tokensValidAfter: { lt: cutoff } }],
        },
        data: { tokensValidAfter: cutoff },
      });

      // A password reset must kill every existing session.
      await tx.refreshSession.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });
  }

  async deleteByUserId(userId: string): Promise<void> {
    await this.prisma.passwordReset.deleteMany({
      where: { userId },
    });
  }

  async deleteExpired(): Promise<number> {
    const result = await this.prisma.passwordReset.deleteMany({
      where: {
        expiresAt: {
          lt: new Date(),
        },
      },
    });
    return result.count;
  }
}
