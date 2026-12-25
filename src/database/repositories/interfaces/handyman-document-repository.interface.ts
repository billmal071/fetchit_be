import { HandymanDocument, Prisma, VerificationStatus } from '@prisma/client';
import { IBaseRepository } from './base-repository.interface';

/**
 * Handyman Document Repository Interface
 *
 * Defines all data access operations for HandymanDocument entity.
 */
export interface IHandymanDocumentRepository extends IBaseRepository<
  HandymanDocument,
  Prisma.HandymanDocumentCreateInput,
  Prisma.HandymanDocumentUpdateInput
> {
  /**
   * Find all documents for a handyman profile
   */
  findByProfileId(
    handymanProfileId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<HandymanDocument[]>;

  // The methods below accept an optional transaction client so callers holding
  // the per-profile lock (PrismaService.withProfileLock) stay inside it.
  create(
    data: Prisma.HandymanDocumentCreateInput,
    tx?: Prisma.TransactionClient,
  ): Promise<HandymanDocument>;
  findById(id: string, tx?: Prisma.TransactionClient): Promise<HandymanDocument | null>;
  update(
    id: string,
    data: Prisma.HandymanDocumentUpdateInput,
    tx?: Prisma.TransactionClient,
  ): Promise<HandymanDocument>;
  delete(id: string, tx?: Prisma.TransactionClient): Promise<void>;

  /** Number of documents whose fileKey is `fileKey`. */
  countByFileKey(fileKey: string, tx?: Prisma.TransactionClient): Promise<number>;

  /**
   * Delete a document by ID and profile ID (ensures ownership).
   * Only deletes while the profile is in one of `allowedProfileStatuses`
   * (checked in the same statement). Returns false when nothing was deleted.
   */
  deleteByIdAndProfileId(
    id: string,
    handymanProfileId: string,
    allowedProfileStatuses: VerificationStatus[],
    tx?: Prisma.TransactionClient,
  ): Promise<boolean>;
}

export const HANDYMAN_DOCUMENT_REPOSITORY = Symbol('HANDYMAN_DOCUMENT_REPOSITORY');
