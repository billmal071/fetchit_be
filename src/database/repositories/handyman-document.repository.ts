import { Injectable } from '@nestjs/common';
import { HandymanDocument, Prisma, VerificationStatus } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { IHandymanDocumentRepository } from './interfaces';

@Injectable()
export class HandymanDocumentRepository implements IHandymanDocumentRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    data: Prisma.HandymanDocumentCreateInput,
    tx?: Prisma.TransactionClient,
  ): Promise<HandymanDocument> {
    return (tx ?? this.prisma).handymanDocument.create({ data });
  }

  async findById(id: string, tx?: Prisma.TransactionClient): Promise<HandymanDocument | null> {
    return (tx ?? this.prisma).handymanDocument.findUnique({
      where: { id },
    });
  }

  async findByProfileId(
    handymanProfileId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<HandymanDocument[]> {
    return (tx ?? this.prisma).handymanDocument.findMany({
      where: { handymanProfileId },
    });
  }

  async findAll(options?: {
    skip?: number;
    take?: number;
    orderBy?: Record<string, 'asc' | 'desc'>;
  }): Promise<HandymanDocument[]> {
    return this.prisma.handymanDocument.findMany({
      skip: options?.skip,
      take: options?.take,
      orderBy: options?.orderBy,
    });
  }

  async count(where?: Prisma.HandymanDocumentWhereInput): Promise<number> {
    return this.prisma.handymanDocument.count({ where });
  }

  async countByFileKey(fileKey: string, tx?: Prisma.TransactionClient): Promise<number> {
    return (tx ?? this.prisma).handymanDocument.count({ where: { fileKey } });
  }

  async update(
    id: string,
    data: Prisma.HandymanDocumentUpdateInput,
    tx?: Prisma.TransactionClient,
  ): Promise<HandymanDocument> {
    return (tx ?? this.prisma).handymanDocument.update({
      where: { id },
      data,
    });
  }

  async delete(id: string, tx?: Prisma.TransactionClient): Promise<void> {
    await (tx ?? this.prisma).handymanDocument.delete({ where: { id } });
  }

  async deleteByIdAndProfileId(
    id: string,
    handymanProfileId: string,
    allowedProfileStatuses: VerificationStatus[],
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    // The profile status is part of the same statement, so a submit that lands
    // between the caller's check and this delete cannot be undercut.
    const { count } = await (tx ?? this.prisma).handymanDocument.deleteMany({
      where: {
        id,
        handymanProfileId,
        handymanProfile: { verificationStatus: { in: allowedProfileStatuses } },
      },
    });
    return count > 0;
  }
}
