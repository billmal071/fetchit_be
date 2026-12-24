import { Injectable } from '@nestjs/common';
import { EmailVerification, Prisma, UserStatus } from '@prisma/client';
import { BadRequestException } from '@/common/exceptions';
import { ERROR_MESSAGES } from '@/common/constants';
import { PrismaService } from '../prisma.service';
import { IEmailVerificationRepository, EmailVerificationWithUser } from './interfaces';

@Injectable()
export class EmailVerificationRepository implements IEmailVerificationRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(data: Prisma.EmailVerificationCreateInput): Promise<EmailVerification> {
    return this.prisma.emailVerification.create({ data });
  }

  async findById(id: string): Promise<EmailVerification | null> {
    return this.prisma.emailVerification.findUnique({
      where: { id },
    });
  }

  async findByToken(token: string): Promise<EmailVerification | null> {
    return this.prisma.emailVerification.findUnique({
      where: { token },
    });
  }

  async findByTokenWithUser(token: string): Promise<EmailVerificationWithUser | null> {
    return this.prisma.emailVerification.findUnique({
      where: { token },
      include: { user: true },
    });
  }

  async findValidByToken(token: string): Promise<EmailVerification | null> {
    return this.prisma.emailVerification.findFirst({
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
  }): Promise<EmailVerification[]> {
    return this.prisma.emailVerification.findMany({
      skip: options?.skip,
      take: options?.take,
      orderBy: options?.orderBy,
    });
  }

  async count(where?: Partial<EmailVerification>): Promise<number> {
    return this.prisma.emailVerification.count({
      where,
    });
  }

  async update(id: string, data: Prisma.EmailVerificationUpdateInput): Promise<EmailVerification> {
    return this.prisma.emailVerification.update({
      where: { id },
      data,
    });
  }

  async delete(id: string): Promise<void> {
    await this.prisma.emailVerification.delete({ where: { id } });
  }

  async markAsUsed(id: string): Promise<void> {
    await this.prisma.emailVerification.update({
      where: { id },
      data: { usedAt: new Date() },
    });
  }

  async invalidateUserTokens(userId: string): Promise<void> {
    await this.prisma.emailVerification.updateMany({
      where: { userId, usedAt: null },
      data: { usedAt: new Date() },
    });
  }

  async verifyAndActivateUser(tokenId: string, userId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // Atomic single-use consume: only one concurrent request can win.
      const consumed = await tx.emailVerification.updateMany({
        where: { id: tokenId, usedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() },
      });
      if (consumed.count === 0) {
        const row = await tx.emailVerification.findUnique({ where: { id: tokenId } });
        if (!row) throw new BadRequestException(ERROR_MESSAGES.TOKEN_INVALID);
        throw new BadRequestException(
          row.usedAt ? ERROR_MESSAGES.TOKEN_ALREADY_USED : ERROR_MESSAGES.TOKEN_EXPIRED,
        );
      }

      await tx.user.update({
        where: { id: userId },
        data: { emailVerified: true },
      });

      // Only promote PENDING -> ACTIVE; never reactivate SUSPENDED/INACTIVE.
      await tx.user.updateMany({
        where: { id: userId, status: UserStatus.PENDING },
        data: { status: UserStatus.ACTIVE },
      });
    });
  }

  async deleteByUserId(userId: string): Promise<void> {
    await this.prisma.emailVerification.deleteMany({
      where: { userId },
    });
  }

  async deleteExpired(): Promise<number> {
    const result = await this.prisma.emailVerification.deleteMany({
      where: {
        expiresAt: {
          lt: new Date(),
        },
      },
    });
    return result.count;
  }
}
