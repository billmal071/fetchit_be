import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DocumentStatus, VerificationStatus } from '@prisma/client';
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
        // first, ordered by their last update.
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

  async approveHandyman(profileId: string, adminUserId: string): Promise<HandymanProfile> {
    const profile = await this.findPendingProfile(profileId, VerificationStatus.VERIFIED);

    const documents = await this.documentRepo.findByProfileId(profileId);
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

    const user = await this.loadUser(profile.userId);
    await this.transition(
      profileId,
      VerificationStatus.VERIFIED,
      adminUserId,
      null,
      profile.updatedAt,
    );

    this.notify(
      EVENTS.HANDYMAN_VERIFIED,
      new HandymanVerifiedEvent(profile.userId, profileId, user.email, user.username),
    );
    await this.audit(adminUserId, AUDIT_ACTIONS.HANDYMAN_APPROVE, profileId);

    return this.reloadProfile(profileId);
  }

  async rejectHandyman(
    profileId: string,
    adminUserId: string,
    dto: RejectHandymanDto,
  ): Promise<HandymanProfile> {
    const profile = await this.findPendingProfile(profileId, VerificationStatus.REJECTED);

    const user = await this.loadUser(profile.userId);
    await this.transition(
      profileId,
      VerificationStatus.REJECTED,
      adminUserId,
      dto.reason,
      profile.updatedAt,
    );

    this.notify(
      EVENTS.HANDYMAN_REJECTED,
      new HandymanRejectedEvent(profile.userId, profileId, user.email, user.username, dto.reason),
    );
    await this.audit(adminUserId, AUDIT_ACTIONS.HANDYMAN_REJECT, profileId, {
      reason: dto.reason,
    });

    return this.reloadProfile(profileId);
  }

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

  private async reloadProfile(profileId: string): Promise<HandymanProfile> {
    const profile = await this.profileRepo.findById(profileId);
    if (!profile) {
      throw new ResourceNotFoundException('HandymanProfile', profileId);
    }
    return profile;
  }

  private loadUser(userId: string): Promise<{ email: string; username: string }> {
    return this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { email: true, username: true },
    });
  }

  /**
   * The DOCUMENTS_SUBMITTED check is repeated inside the UPDATE, so when two
   * admins (or a double click) act at once exactly one wins; the loser gets the
   * status it found and no event or email is sent twice.
   */
  private async transition(
    profileId: string,
    to: VerificationStatus,
    adminUserId: string,
    rejectionReason: string | null,
    expectedUpdatedAt: Date,
  ): Promise<void> {
    const moved = await this.profileRepo.transitionVerificationStatus(
      profileId,
      [VerificationStatus.DOCUMENTS_SUBMITTED],
      to,
      adminUserId,
      rejectionReason,
      expectedUpdatedAt,
    );
    if (!moved) {
      const latest = await this.profileRepo.findById(profileId);
      if (!latest) {
        throw new ResourceNotFoundException('HandymanProfile', profileId);
      }
      throw new InvalidVerificationTransitionException(latest.verificationStatus, to);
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

  /** Best-effort, for the same reason as `notify`. */
  private async audit(
    adminUserId: string,
    action: string,
    profileId: string,
    details?: Record<string, string>,
  ): Promise<void> {
    try {
      await this.auditService.log({
        userId: adminUserId,
        action,
        entity: 'HandymanProfile',
        entityId: profileId,
        details,
      });
    } catch (error) {
      this.logger.error(`Failed to record ${action} for handyman profile ${profileId}: ${error}`);
    }
  }

  async reviewDocument(
    profileId: string,
    docId: string,
    adminUserId: string,
    dto: ReviewDocumentDto,
  ): Promise<IDocumentWithSignedUrl> {
    const document = await this.documentRepo.findById(docId);

    if (!document || document.handymanProfileId !== profileId) {
      throw new ResourceNotFoundException('HandymanDocument', docId);
    }

    const updated = await this.documentRepo.update(docId, {
      status: dto.status,
      rejectionReason: dto.status === 'REJECTED' ? dto.rejectionReason : null,
      reviewedBy: { connect: { id: adminUserId } },
      reviewedAt: new Date(),
    });

    await this.auditService.log({
      userId: adminUserId,
      action: AUDIT_ACTIONS.DOCUMENT_REVIEW,
      entity: 'HandymanDocument',
      entityId: docId,
      details: { status: dto.status },
    });

    // Also a DOCUMENT_ACCESS entry, distinct from DOCUMENT_REVIEW above: an
    // auditor filtering "every time a signed URL was issued for this
    // document" by action type would otherwise miss this one. Best-effort,
    // same reasoning as logDocumentAccess below.
    await this.logDocumentAccess(adminUserId, docId);

    if (dto.status === DocumentStatus.REJECTED) {
      await this.rejectProfileOverDocument(profileId, adminUserId, updated);
    }

    const { fileKey, ...rest } = updated;
    const fileUrl = await this.storage.getSignedUrl(fileKey, CACHE_TTL.FIVE_MINUTES);

    return { ...rest, fileUrl };
  }

  /**
   * Rejecting a required document while the profile is under review would
   * strand the handyman: approval needs every required document approved, and
   * documents are locked for them until the profile leaves DOCUMENTS_SUBMITTED.
   * So the profile is sent back (REJECTED) with the document's reason, which
   * lets them replace the document and resubmit. Optional documents
   * (PROOF_OF_ADDRESS) do not block approval and do not trigger this.
   */
  private async rejectProfileOverDocument(
    profileId: string,
    adminUserId: string,
    document: HandymanDocument,
  ): Promise<void> {
    if (!REQUIRED_HANDYMAN_DOCUMENT_TYPES.includes(document.type)) {
      return;
    }
    const profile = await this.profileRepo.findById(profileId);
    if (!profile || profile.verificationStatus !== VerificationStatus.DOCUMENTS_SUBMITTED) {
      return;
    }

    const reason = document.rejectionReason ?? `${document.type} was rejected`;
    const moved = await this.profileRepo.transitionVerificationStatus(
      profileId,
      [VerificationStatus.DOCUMENTS_SUBMITTED],
      VerificationStatus.REJECTED,
      adminUserId,
      reason,
    );
    if (!moved) {
      // Another admin already decided; nothing left to do.
      return;
    }

    try {
      const user = await this.loadUser(profile.userId);
      this.notify(
        EVENTS.HANDYMAN_REJECTED,
        new HandymanRejectedEvent(profile.userId, profileId, user.email, user.username, reason),
      );
    } catch (error) {
      this.logger.error(`Failed to notify handyman profile ${profileId} of rejection: ${error}`);
    }
    await this.audit(adminUserId, AUDIT_ACTIONS.HANDYMAN_REJECT, profileId, { reason });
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
