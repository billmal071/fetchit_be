import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DocumentStatus, VerificationStatus } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import type { HandymanProfile, HandymanDocument } from '@prisma/client';
import {
  HANDYMAN_PROFILE_REPOSITORY,
  IHandymanProfileRepository,
  HANDYMAN_DOCUMENT_REPOSITORY,
  IHandymanDocumentRepository,
} from '@/database/repositories';
import { PrismaService } from '@/database/prisma.service';
import { AuditService } from '@common/services/audit.service';
import { PaginationDto } from '@common/dto/pagination.dto';
import { createPaginationMeta } from '@common/utils/pagination.util';
import {
  EVENTS,
  AUDIT_ACTIONS,
  CACHE_TTL,
  REQUIRED_HANDYMAN_DOCUMENT_TYPES,
} from '@common/constants';
import { IDocumentWithSignedUrl } from '@common/interfaces';
import { StorageService } from '@/storage';
import { BadRequestException } from '@common/exceptions/base.exception';
import {
  ResourceNotFoundException,
  InvalidVerificationTransitionException,
  StaleVerificationSubmissionException,
} from '@common/exceptions/domain.exception';
import { HandymanVerifiedEvent, HandymanRejectedEvent } from '@common/events';
import { IPaginatedResult } from '@common/interfaces';
import { RejectHandymanDto, ReviewDocumentDto } from './dto';

@Injectable()
export class AdminVerificationService {
  private readonly logger = new Logger(AdminVerificationService.name);

  constructor(
    @Inject(HANDYMAN_PROFILE_REPOSITORY)
    private readonly profileRepo: IHandymanProfileRepository,
    @Inject(HANDYMAN_DOCUMENT_REPOSITORY)
    private readonly documentRepo: IHandymanDocumentRepository,
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly auditService: AuditService,
    private readonly storage: StorageService,
  ) {}

  async getPendingHandymen(pagination: PaginationDto): Promise<IPaginatedResult<HandymanProfile>> {
    const page = pagination.page ?? 1;
    const limit = pagination.limit ?? 10;
    const skip = pagination.skip;

    const [profiles, total] = await Promise.all([
      this.prisma.handymanProfile.findMany({
        where: { verificationStatus: VerificationStatus.DOCUMENTS_SUBMITTED },
        include: {
          user: {
            select: { id: true, username: true, email: true, avatar: true },
          },
        },
        skip,
        take: limit,
        // Oldest submission first. `submittedAt` is null on rows submitted before
        // that column existed; those are older than any dated row, so they come
        // first, ordered by their last update. (Once such a row has had a
        // document reviewed it carries that last update as its `submittedAt`.)
        orderBy: [{ submittedAt: { sort: 'asc', nulls: 'first' } }, { updatedAt: 'asc' }],
      }),
      this.prisma.handymanProfile.count({
        where: { verificationStatus: VerificationStatus.DOCUMENTS_SUBMITTED },
      }),
    ]);

    return {
      data: profiles,
      meta: createPaginationMeta(page, limit, total),
    };
  }

  async getHandymanForReview(
    profileId: string,
    adminUserId: string,
  ): Promise<HandymanProfile & { documents: IDocumentWithSignedUrl[] }> {
    const profile = await this.profileRepo.findWithDocuments(profileId);

    if (!profile) {
      throw new ResourceNotFoundException('HandymanProfile', profileId);
    }

    // `findWithDocuments` includes `documents`, which the static
    // `HandymanProfile` type doesn't declare — cast once at this boundary
    // rather than widening the repository interface's return type.
    const { documents, ...rest } = profile as HandymanProfile & { documents: HandymanDocument[] };

    const signedDocuments = await Promise.all(
      documents.map(async ({ fileKey, ...doc }) => {
        const fileUrl = await this.storage.getSignedUrl(fileKey, CACHE_TTL.FIVE_MINUTES);

        // Bug #17 requires logging every access to an identity document. This
        // is specifically the sensitive case: an admin viewing another user's
        // government ID / selfie / address proof. Best-effort: this is a read
        // path, so a failed audit insert must not turn a successful review
        // load into a 500.
        await this.logDocumentAccess(adminUserId, doc.id);

        return { ...doc, fileUrl };
      }),
    );

    return { ...rest, documents: signedDocuments };
  }

  async approveHandyman(
    profileId: string,
    adminUserId: string,
    reviewedUpdatedAt?: Date,
  ): Promise<HandymanProfile> {
    const profile = await this.findPendingProfile(profileId, VerificationStatus.VERIFIED);
    const user = await this.loadUser(profile.userId);

    // Everything the decision depends on (status, version, the documents) is
    // read and the transition written under the per-profile lock, so a
    // concurrent reviewDocument / upload / delete / reject cannot change them in
    // between. The decision audit is written in the same transaction; the event
    // is emitted after the commit.
    const decided = await this.prisma.withProfileLock(profileId, async (tx) => {
      const current = await this.lockedPendingProfile(
        tx,
        profileId,
        VerificationStatus.VERIFIED,
        reviewedUpdatedAt,
      );

      const documents = await this.documentRepo.findByProfileId(profileId, tx);
      const approvedTypes = new Set(
        documents.filter((d) => d.status === DocumentStatus.APPROVED).map((d) => d.type),
      );
      const missing = REQUIRED_HANDYMAN_DOCUMENT_TYPES.filter((type) => !approvedTypes.has(type));
      const unreviewed = documents.filter((d) => d.status === DocumentStatus.PENDING);
      if (missing.length || unreviewed.length) {
        throw new BadRequestException(
          'Every required document (' +
            REQUIRED_HANDYMAN_DOCUMENT_TYPES.join(', ') +
            ') must be approved, and none left pending, before the handyman can be verified. ' +
            'If a required document is missing or rejected, reject the handyman so they can add or replace it.',
        );
      }

      await this.transition(
        profileId,
        VerificationStatus.VERIFIED,
        adminUserId,
        null,
        current.updatedAt,
        tx,
      );
      // In the transaction: an audit failure rolls the decision back and the
      // admin retries, rather than a committed decision with no audit entry
      // (once the profile leaves review, repeating the decision is impossible).
      await this.auditDecision(tx, adminUserId, AUDIT_ACTIONS.HANDYMAN_APPROVE, profileId);
      return this.reloadProfile(profileId, tx);
    });

    this.notify(
      EVENTS.HANDYMAN_VERIFIED,
      new HandymanVerifiedEvent(profile.userId, profileId, user.email, user.username),
    );

    return decided;
  }

  async rejectHandyman(
    profileId: string,
    adminUserId: string,
    dto: Pick<RejectHandymanDto, 'reason'>,
    reviewedUpdatedAt?: Date,
  ): Promise<HandymanProfile> {
    const profile = await this.findPendingProfile(profileId, VerificationStatus.REJECTED);
    const user = await this.loadUser(profile.userId);

    const decided = await this.prisma.withProfileLock(profileId, async (tx) => {
      const current = await this.lockedPendingProfile(
        tx,
        profileId,
        VerificationStatus.REJECTED,
        reviewedUpdatedAt,
      );
      await this.transition(
        profileId,
        VerificationStatus.REJECTED,
        adminUserId,
        dto.reason,
        current.updatedAt,
        tx,
      );
      await this.auditDecision(tx, adminUserId, AUDIT_ACTIONS.HANDYMAN_REJECT, profileId, {
        reason: dto.reason,
      });
      return this.reloadProfile(profileId, tx);
    });

    this.notify(
      EVENTS.HANDYMAN_REJECTED,
      new HandymanRejectedEvent(
        profile.userId,
        profileId,
        user.email,
        user.username,
        dto.reason,
        decided.submittedAt,
      ),
    );

    return decided;
  }

  /** Unlocked read for the 404 / early status check and to find the user to notify. */
  private async findPendingProfile(
    profileId: string,
    to: VerificationStatus,
  ): Promise<HandymanProfile> {
    const profile = await this.profileRepo.findById(profileId);
    if (!profile) {
      throw new ResourceNotFoundException('HandymanProfile', profileId);
    }
    if (profile.verificationStatus !== VerificationStatus.DOCUMENTS_SUBMITTED) {
      throw new InvalidVerificationTransitionException(profile.verificationStatus, to);
    }
    return profile;
  }

  /**
   * Re-read the profile under the lock. When the admin supplied the version they
   * reviewed (`updatedAt` from getHandymanForReview), a different current
   * version means the profile was rejected/resubmitted since: refuse (409).
   */
  private async lockedPendingProfile(
    tx: Prisma.TransactionClient,
    profileId: string,
    to: VerificationStatus,
    reviewedUpdatedAt: Date | undefined,
  ): Promise<HandymanProfile> {
    const profile = await this.profileRepo.findById(profileId, tx);
    if (!profile) {
      throw new ResourceNotFoundException('HandymanProfile', profileId);
    }
    if (profile.verificationStatus !== VerificationStatus.DOCUMENTS_SUBMITTED) {
      throw new InvalidVerificationTransitionException(profile.verificationStatus, to);
    }
    this.assertReviewedVersion(profile, reviewedUpdatedAt, to);
    return profile;
  }

  /**
   * 409 when the admin reviewed a different version. An omitted version is
   * accepted while admin clients roll out (TODO: make it required): the caller
   * has still checked the profile is under review, under the lock, so only the
   * reject-then-resubmit case goes undetected. Logged so the follow-up can
   * confirm nothing omits it any more.
   */
  private assertReviewedVersion(
    profile: HandymanProfile,
    reviewedUpdatedAt: Date | undefined,
    action: string,
  ): void {
    if (reviewedUpdatedAt === undefined) {
      this.logger.warn(
        `${action} on handyman profile ${profile.id} without reviewedUpdatedAt; ` +
          'stale-review check skipped (client predates it)',
      );
      return;
    }
    if (reviewedUpdatedAt.getTime() !== profile.updatedAt.getTime()) {
      throw new StaleVerificationSubmissionException();
    }
  }

  /** The row as the decision wrote it, read inside the lock. */
  private async reloadProfile(
    profileId: string,
    tx: Prisma.TransactionClient,
  ): Promise<HandymanProfile> {
    const profile = await this.profileRepo.findById(profileId, tx);
    if (!profile) {
      throw new ResourceNotFoundException('HandymanProfile', profileId);
    }
    return profile;
  }

  private loadUser(
    userId: string,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<{ email: string; username: string }> {
    return client.user.findUniqueOrThrow({
      where: { id: userId },
      select: { email: true, username: true },
    });
  }

  /**
   * Runs under the per-profile lock. The DOCUMENTS_SUBMITTED + version check is
   * also repeated inside the UPDATE as a backstop.
   */
  private async transition(
    profileId: string,
    to: VerificationStatus,
    adminUserId: string,
    rejectionReason: string | null,
    expectedUpdatedAt: Date,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const moved = await this.profileRepo.transitionVerificationStatus(
      profileId,
      [VerificationStatus.DOCUMENTS_SUBMITTED],
      to,
      adminUserId,
      rejectionReason,
      expectedUpdatedAt,
      tx,
    );
    if (!moved) {
      // Unreachable while the lock is held (we just read this version), but the
      // conditional UPDATE stays as a backstop.
      throw new InvalidVerificationTransitionException('CHANGED_CONCURRENTLY', to);
    }
  }

  /** Best-effort: the decision is committed, so a failed emit must not fail the request. */
  private notify(event: string, payload: HandymanVerifiedEvent | HandymanRejectedEvent): void {
    try {
      this.eventEmitter.emit(event, payload);
    } catch (error) {
      this.logger.error(
        `Failed to emit ${event} for handyman profile ${payload.handymanProfileId}: ${error}`,
      );
    }
  }

  /**
   * Profile-decision audit entry, written in the decision's own transaction: if
   * it cannot be written the decision rolls back and the admin gets an error to
   * retry, the same policy as DOCUMENT_REVIEW.
   */
  private async auditDecision(
    tx: Prisma.TransactionClient,
    adminUserId: string,
    action: string,
    profileId: string,
    details?: Record<string, string>,
  ): Promise<void> {
    await this.auditService.log(
      { userId: adminUserId, action, entity: 'HandymanProfile', entityId: profileId, details },
      tx,
    );
  }

  async reviewDocument(
    profileId: string,
    docId: string,
    adminUserId: string,
    dto: ReviewDocumentDto,
  ): Promise<IDocumentWithSignedUrl & { profileUpdatedAt: Date }> {
    const reviewedUpdatedAt =
      dto.reviewedUpdatedAt == null ? undefined : new Date(dto.reviewedUpdatedAt);

    // The document update, its DOCUMENT_REVIEW audit row, the profile version
    // bump and, for a rejected required document, the profile's move to
    // REJECTED all commit atomically under the per-profile lock. So a concurrent
    // approve either sees this review or ran first, and the profile is read
    // under the same lock, so a rejection applies to the submission that exists
    // *now*; a resubmission cannot interleave.
    const reviewed = await this.prisma.withProfileLock(profileId, async (tx) => {
      const document = await this.documentRepo.findById(docId, tx);
      if (!document || document.handymanProfileId !== profileId) {
        throw new ResourceNotFoundException('HandymanDocument', docId);
      }

      const profile = await this.profileRepo.findById(profileId, tx);
      if (!profile) {
        throw new ResourceNotFoundException('HandymanProfile', profileId);
      }
      // Documents are only reviewable while the profile is under review; after
      // approval (VERIFIED) or while the handyman is editing, a review would
      // change a document the decision no longer matches.
      if (profile.verificationStatus !== VerificationStatus.DOCUMENTS_SUBMITTED) {
        throw new InvalidVerificationTransitionException(
          profile.verificationStatus,
          VerificationStatus.DOCUMENTS_SUBMITTED,
        );
      }
      this.assertReviewedVersion(profile, reviewedUpdatedAt, `document review ${docId}`);

      const updated = await this.documentRepo.update(
        docId,
        {
          status: dto.status,
          rejectionReason: dto.status === 'REJECTED' ? dto.rejectionReason : null,
          reviewedBy: { connect: { id: adminUserId } },
          reviewedAt: new Date(),
        },
        tx,
      );

      // In the same transaction: if the audit row cannot be written, the review
      // rolls back and the admin gets an error to retry, rather than a committed
      // review with no audit trail.
      await this.auditService.log(
        {
          userId: adminUserId,
          action: AUDIT_ACTIONS.DOCUMENT_REVIEW,
          entity: 'HandymanDocument',
          entityId: docId,
          details: { status: dto.status },
        },
        tx,
      );

      // Signed inside the transaction: if signing fails the review rolls back,
      // so the admin never gets an error for a review that committed (and whose
      // new profile version they would then not have).
      const fileUrl = await this.storage.getSignedUrl(updated.fileKey, CACHE_TTL.FIVE_MINUTES);

      if (
        dto.status === DocumentStatus.REJECTED &&
        REQUIRED_HANDYMAN_DOCUMENT_TYPES.includes(updated.type) &&
        profile.verificationStatus === VerificationStatus.DOCUMENTS_SUBMITTED &&
        !(await this.hasOtherLiveDocument(profile, docId, updated.type, tx))
      ) {
        // Rejecting a required document while the profile is under review would
        // strand the handyman (approval needs every required document approved
        // and documents are locked for them until the profile leaves
        // DOCUMENTS_SUBMITTED), so the profile goes back to REJECTED with the
        // document's reason. Optional documents (PROOF_OF_ADDRESS) don't, nor
        // does a required one while another document of the same type is still
        // usable in the current submission (PENDING, or APPROVED during it), as
        // approval is still reachable through it.
        const reason = updated.rejectionReason ?? `${updated.type} was rejected`;
        const moved = await this.profileRepo.transitionVerificationStatus(
          profileId,
          [VerificationStatus.DOCUMENTS_SUBMITTED],
          VerificationStatus.REJECTED,
          adminUserId,
          reason,
          profile.updatedAt,
          tx,
        );
        if (!moved) {
          // Throwing rolls back the document update above: a rejected required
          // document must never be committed without the profile transition.
          throw new StaleVerificationSubmissionException();
        }
        await this.auditDecision(tx, adminUserId, AUDIT_ACTIONS.HANDYMAN_REJECT, profileId, {
          reason,
        });
        // The recipient is looked up before commit: if the lookup fails the
        // rejection rolls back and can be retried, rather than committing a
        // rejection whose notice can then never be sent.
        const user = await this.loadUser(profile.userId, tx);
        // The submission this rejection decided, so the notice can be withheld
        // if the handyman has already resubmitted by the time it is delivered.
        const rejected = await this.reloadProfile(profileId, tx);
        const rejection = {
          userId: profile.userId,
          email: user.email,
          username: user.username,
          reason,
          submittedAt: rejected.submittedAt,
        };
        return { updated, fileUrl, rejection, profileUpdatedAt: rejected.updatedAt };
      }

      // Every document review changes the profile's version, so a second admin
      // holding the same reviewedUpdatedAt gets a 409 instead of silently
      // reviewing on top of this decision.
      // A profile submitted before `submittedAt` existed has no boundary to
      // tell this submission's approvals from an earlier one's, and the stand-in
      // used by `submissionBoundary` (`updatedAt`) moves with this very bump.
      // So the first review of such a profile records that boundary for the
      // rest of the submission's reviews.
      const touched = profile.submittedAt
        ? await this.profileRepo.bumpVersion(profileId, profile.updatedAt, tx)
        : await this.profileRepo.bumpVersion(profileId, profile.updatedAt, tx, profile.updatedAt);
      return { updated, fileUrl, rejection: null, profileUpdatedAt: touched.updatedAt };
    });
    const { updated, fileUrl, rejection, profileUpdatedAt } = reviewed;

    // Committed. Everything below is notification/access-audit work, and
    // none of it may hold the response back: it carries `profileUpdatedAt`,
    // the version token the admin needs for the next write.
    if (rejection) {
      this.notify(
        EVENTS.HANDYMAN_REJECTED,
        new HandymanRejectedEvent(
          rejection.userId,
          profileId,
          rejection.email,
          rejection.username,
          rejection.reason,
          rejection.submittedAt,
        ),
      );
    }

    // Also a DOCUMENT_ACCESS entry, distinct from DOCUMENT_REVIEW above: an
    // auditor filtering "every time a signed URL was issued for this
    // document" by action type would otherwise miss this one. Best-effort and
    // not awaited: the write has no statement timeout, and a stalled one would
    // otherwise time the request out after the review committed, leaving the
    // admin without the new version token. `logDocumentAccess` catches its own
    // failures, so there is no unhandled rejection.
    void this.logDocumentAccess(adminUserId, docId);

    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- strip the key from the response
    const { fileKey, ...rest } = updated;
    return { ...rest, fileUrl, profileUpdatedAt };
  }

  /**
   * Whether the profile has another document of `type` besides `docId` that
   * the current submission can still be approved with: PENDING, or APPROVED
   * during this submission (reviewed at or after its boundary). So the outcome
   * does not depend on the order an admin reviews duplicates in. An approval
   * from an earlier submission does not count. Read with the caller's
   * transaction, under the per-profile lock.
   */
  private async hasOtherLiveDocument(
    profile: HandymanProfile,
    docId: string,
    type: HandymanDocument['type'],
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const documents = await this.documentRepo.findByProfileId(profile.id, tx);
    const boundary = this.submissionBoundary(profile).getTime();
    return documents.some(
      (d) =>
        d.id !== docId &&
        d.type === type &&
        (d.status === DocumentStatus.PENDING ||
          (d.status === DocumentStatus.APPROVED &&
            d.reviewedAt !== null &&
            d.reviewedAt.getTime() >= boundary)),
    );
  }

  /**
   * The instant the profile's current submission started, for telling its
   * document reviews from an earlier submission's. `submittedAt` when the
   * profile has one. A profile queued before that column existed has none until
   * its first document review records one (see `reviewDocument`); until then
   * its `updatedAt` stands in: submitting set it, and every review of an
   * earlier submission happened before that.
   */
  private submissionBoundary(profile: HandymanProfile): Date {
    return profile.submittedAt ?? profile.updatedAt;
  }

  private async logDocumentAccess(adminUserId: string, documentId: string): Promise<void> {
    try {
      await this.auditService.log({
        userId: adminUserId,
        action: AUDIT_ACTIONS.DOCUMENT_ACCESS,
        entity: 'HandymanDocument',
        entityId: documentId,
      });
    } catch (error) {
      this.logger.warn(`Failed to record DOCUMENT_ACCESS for ${documentId}: ${error}`);
    }
  }
}
