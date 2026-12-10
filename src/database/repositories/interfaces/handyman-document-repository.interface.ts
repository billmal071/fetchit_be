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
  findByProfileId(handymanProfileId: string): Promise<HandymanDocument[]>;

  /**
   * Delete a document by ID and profile ID (ensures ownership).
   * Only deletes while the profile is in one of `allowedProfileStatuses`
   * (checked in the same statement). Returns false when nothing was deleted.
   */
  deleteByIdAndProfileId(
    id: string,
    handymanProfileId: string,
    allowedProfileStatuses: VerificationStatus[],
  ): Promise<boolean>;
}

export const HANDYMAN_DOCUMENT_REPOSITORY = Symbol('HANDYMAN_DOCUMENT_REPOSITORY');
