import { HandymanProfile, Prisma, VerificationStatus } from '@prisma/client';
import { IBaseRepository } from './base-repository.interface';

/**
 * Handyman Profile Repository Interface
 *
 * Defines all data access operations for HandymanProfile entity.
 * Does not extend ISoftDeleteRepository as HandymanProfile has no deletedAt field.
 */
export interface IHandymanProfileRepository extends IBaseRepository<
  HandymanProfile,
  Prisma.HandymanProfileCreateInput,
  Prisma.HandymanProfileUpdateInput
> {
  /**
   * Find handyman profile by user ID
   */
  findByUserId(userId: string): Promise<HandymanProfile | null>;

  /** Same as the base `findById`, optionally inside a caller's transaction. */
  findById(id: string, tx?: Prisma.TransactionClient): Promise<HandymanProfile | null>;

  /**
   * Return the handyman profile for a user, creating a default UNVERIFIED
   * profile if none exists yet. Idempotent and safe under concurrent
   * first-time reads (userId is unique).
   */
  ensureByUserId(userId: string): Promise<HandymanProfile>;

  /**
   * Like ensureByUserId, but returns the profile with documents, categories,
   * and user info included.
   */
  ensureByUserIdWithDetails(userId: string): Promise<HandymanProfile>;

  /**
   * Find handyman profile by user ID with documents, categories, and user info
   */
  findByUserIdWithDetails(userId: string): Promise<HandymanProfile | null>;

  /**
   * Find handyman profile with documents, categories, and user info
   */
  findWithDocuments(id: string): Promise<HandymanProfile | null>;

  /**
   * Set `updatedAt` to a value strictly later than `previous`, changing only
   * the profile's version. Used when a document review must invalidate other
   * admins' reviewedUpdatedAt without changing anything else on the profile.
   *
   * `legacySubmittedAt` is only for a profile whose `submittedAt` is null
   * (submitted before the column existed): it is stored as the submission's
   * `submittedAt` in the same statement.
   */
  bumpVersion(
    id: string,
    previous: Date,
    tx?: Prisma.TransactionClient,
    legacySubmittedAt?: Date,
  ): Promise<HandymanProfile>;

  /**
   * Atomically move a profile from one of the `from` statuses to `to`.
   * Returns false (and writes nothing) if the profile is not currently in one
   * of them, e.g. because a concurrent request already moved it.
   */
  transitionVerificationStatus(
    id: string,
    from: VerificationStatus[],
    to: VerificationStatus,
    reviewedById?: string,
    rejectionReason?: string | null,
    expectedUpdatedAt?: Date,
    tx?: Prisma.TransactionClient,
  ): Promise<boolean>;
}

export const HANDYMAN_PROFILE_REPOSITORY = Symbol('HANDYMAN_PROFILE_REPOSITORY');
