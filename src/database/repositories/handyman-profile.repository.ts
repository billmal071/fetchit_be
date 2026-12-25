import { Injectable } from '@nestjs/common';
import { HandymanProfile, Prisma, VerificationStatus } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { IHandymanProfileRepository } from './interfaces';

@Injectable()
export class HandymanProfileRepository implements IHandymanProfileRepository {
  constructor(private readonly prisma: PrismaService) {}

  // Shared "with details" shape so findByUserIdWithDetails and
  // ensureByUserIdWithDetails always return the same relations.
  private static readonly detailsInclude = {
    documents: true,
    categories: {
      include: { category: true },
    },
    user: {
      select: {
        id: true,
        username: true,
        email: true,
        avatar: true,
        phone: true,
      },
    },
  } satisfies Prisma.HandymanProfileInclude;

  async create(data: Prisma.HandymanProfileCreateInput): Promise<HandymanProfile> {
    return this.prisma.handymanProfile.create({ data });
  }

  async findById(id: string, tx?: Prisma.TransactionClient): Promise<HandymanProfile | null> {
    return (tx ?? this.prisma).handymanProfile.findUnique({
      where: { id },
    });
  }

  async findByUserId(userId: string): Promise<HandymanProfile | null> {
    return this.prisma.handymanProfile.findUnique({
      where: { userId },
    });
  }

  async ensureByUserId(userId: string): Promise<HandymanProfile> {
    return this.getOrCreate(userId);
  }

  async ensureByUserIdWithDetails(userId: string): Promise<HandymanProfile> {
    return this.getOrCreate(userId, HandymanProfileRepository.detailsInclude);
  }

  /**
   * Get-or-create a handyman profile by userId. Race-safe: on the rare
   * concurrent first-time read where two requests both try to create, the
   * loser's P2002 unique-constraint error is swallowed and the row is re-read.
   * A default profile has verificationStatus UNVERIFIED (schema default).
   */
  private async getOrCreate(
    userId: string,
    include?: Prisma.HandymanProfileInclude,
  ): Promise<HandymanProfile> {
    const existing = await this.prisma.handymanProfile.findUnique({ where: { userId }, include });
    if (existing) {
      return existing;
    }
    try {
      return await this.prisma.handymanProfile.create({ data: { userId }, include });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002' // unique constraint (userId) — created concurrently
      ) {
        return this.prisma.handymanProfile.findUniqueOrThrow({ where: { userId }, include });
      }
      throw error;
    }
  }

  async findByUserIdWithDetails(userId: string): Promise<HandymanProfile | null> {
    return this.prisma.handymanProfile.findUnique({
      where: { userId },
      include: HandymanProfileRepository.detailsInclude,
    });
  }

  async findWithDocuments(id: string): Promise<HandymanProfile | null> {
    return this.prisma.handymanProfile.findUnique({
      where: { id },
      include: {
        documents: true,
        categories: {
          include: { category: true },
        },
        user: {
          select: {
            id: true,
            username: true,
            email: true,
            avatar: true,
            phone: true,
          },
        },
      },
    });
  }

  async findAll(options?: {
    skip?: number;
    take?: number;
    orderBy?: Record<string, 'asc' | 'desc'>;
  }): Promise<HandymanProfile[]> {
    return this.prisma.handymanProfile.findMany({
      skip: options?.skip,
      take: options?.take,
      orderBy: options?.orderBy,
    });
  }

  async count(where?: Partial<HandymanProfile>): Promise<number> {
    return this.prisma.handymanProfile.count({
      where: where as Prisma.HandymanProfileWhereInput,
    });
  }

  async update(id: string, data: Prisma.HandymanProfileUpdateInput): Promise<HandymanProfile> {
    return this.prisma.handymanProfile.update({
      where: { id },
      data,
    });
  }

  async bumpVersion(
    id: string,
    previous: Date,
    tx?: Prisma.TransactionClient,
    legacySubmittedAt?: Date,
  ): Promise<HandymanProfile> {
    // Strictly later than `previous`, even within the same millisecond, so the
    // version always changes.
    const updatedAt = new Date(Math.max(Date.now(), previous.getTime() + 1));
    return (tx ?? this.prisma).handymanProfile.update({
      where: { id },
      data: { updatedAt, ...(legacySubmittedAt ? { submittedAt: legacySubmittedAt } : {}) },
    });
  }

  async delete(id: string): Promise<void> {
    await this.prisma.handymanProfile.delete({ where: { id } });
  }

  async transitionVerificationStatus(
    id: string,
    from: VerificationStatus[],
    to: VerificationStatus,
    reviewedById?: string,
    rejectionReason?: string | null,
    expectedUpdatedAt?: Date,
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    // The expected current status is part of the WHERE, so concurrent
    // transitions cannot both succeed: exactly one UPDATE matches a row.
    const { count } = await (tx ?? this.prisma).handymanProfile.updateMany({
      where: {
        id,
        verificationStatus: { in: from },
        // Optionally bound to the exact submission the caller read: a resubmit
        // after a reject bumps updatedAt, so a stale decision no longer matches.
        ...(expectedUpdatedAt ? { updatedAt: expectedUpdatedAt } : {}),
      },
      data: {
        verificationStatus: to,
        reviewedById,
        rejectionReason,
        verifiedAt: to === VerificationStatus.VERIFIED ? new Date() : undefined,
        submittedAt: to === VerificationStatus.DOCUMENTS_SUBMITTED ? new Date() : undefined,
      },
    });
    return count > 0;
  }
}
