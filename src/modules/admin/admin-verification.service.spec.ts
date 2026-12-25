import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { VerificationStatus } from '@prisma/client';
import { AdminVerificationService } from './admin-verification.service';
import { HANDYMAN_PROFILE_REPOSITORY, HANDYMAN_DOCUMENT_REPOSITORY } from '@/database/repositories';
import { PrismaService } from '@/database/prisma.service';
import { AuditService } from '@common/services/audit.service';
import { StorageService } from '@/storage';
import { EVENTS } from '@common/constants';
import { PaginationDto } from '@common/dto/pagination.dto';
import { BadRequestException } from '@common/exceptions/base.exception';
import {
  ResourceNotFoundException,
  InvalidVerificationTransitionException,
  StaleVerificationSubmissionException,
} from '@common/exceptions/domain.exception';

describe('AdminVerificationService', () => {
  let service: AdminVerificationService;
  let mockProfileRepo: Record<string, jest.Mock>;
  let mockDocumentRepo: Record<string, jest.Mock>;
  let mockPrisma: Record<string, Record<string, jest.Mock>>;
  // `user` is pointed at mockPrisma.user in beforeEach, so a lookup made inside
  // the lock (tx.user) and one made outside it share the same mocks.
  const mockTx: { __tx: true; user?: unknown } = { __tx: true };
  let mockEventEmitter: { emit: jest.Mock };
  let mockAuditService: { log: jest.Mock };
  let mockStorage: { getSignedUrl: jest.Mock };

  const adminUserId = 'admin-1';
  const profileId = 'profile-1';
  const handymanUserId = 'user-1';

  const mockProfile = {
    id: profileId,
    userId: handymanUserId,
    bio: 'Experienced plumber',
    location: 'Lagos',
    verificationStatus: VerificationStatus.DOCUMENTS_SUBMITTED,
    // Null (a profile queued before the column existed) is covered separately.
    submittedAt: new Date(Date.now() - 3_600_000) as Date | null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  // The version the admin loaded: matches the profile as read under the lock.
  const REVIEWED = mockProfile.updatedAt.toISOString();

  const mockDocument = {
    id: 'doc-1',
    handymanProfileId: profileId,
    type: 'GOVERNMENT_ID',
    fileKey: 'handyman-documents/profile-1/government_id/doc.pdf',
    fileName: 'id-card.pdf',
    status: 'PENDING',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockUser = {
    email: 'handyman@example.com',
    username: 'handyman1',
  };

  beforeEach(async () => {
    mockProfileRepo = {
      findById: jest.fn(),
      findWithDocuments: jest.fn(),
      transitionVerificationStatus: jest.fn(),
      // Default: the version moves on by 1ms, as the real repository guarantees.
      bumpVersion: jest.fn(async (_id: string, previous: Date) => ({
        ...mockProfile,
        updatedAt: new Date(previous.getTime() + 1),
      })),
    };

    mockDocumentRepo = {
      findById: jest.fn(),
      // Default: no other documents on the profile.
      findByProfileId: jest.fn().mockResolvedValue([]),
      update: jest.fn(),
    };

    mockPrisma = {
      user: { findUniqueOrThrow: jest.fn() },
      handymanProfile: { findMany: jest.fn(), count: jest.fn() },
      // Runs the callback with a sentinel tx so tests can assert the repos were
      // called inside the lock.
      withProfileLock: jest.fn((_id: string, fn: (tx: unknown) => unknown) => fn(mockTx)),
    } as unknown as typeof mockPrisma;
    mockTx.user = mockPrisma.user;

    mockEventEmitter = { emit: jest.fn() };
    mockAuditService = { log: jest.fn() };
    mockStorage = {
      getSignedUrl: jest.fn(async (key: string) => `https://files.test/${key}?signed=1`),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminVerificationService,
        { provide: HANDYMAN_PROFILE_REPOSITORY, useValue: mockProfileRepo },
        { provide: HANDYMAN_DOCUMENT_REPOSITORY, useValue: mockDocumentRepo },
        { provide: PrismaService, useValue: mockPrisma },
        { provide: EventEmitter2, useValue: mockEventEmitter },
        { provide: AuditService, useValue: mockAuditService },
        { provide: StorageService, useValue: mockStorage },
      ],
    }).compile();

    service = module.get<AdminVerificationService>(AdminVerificationService);
  });

  describe('getHandymanForReview', () => {
    it('returns the profile with each document mapped to a signed URL, and audits the access', async () => {
      const profileWithDocs = { ...mockProfile, documents: [mockDocument] };
      mockProfileRepo.findWithDocuments.mockResolvedValue(profileWithDocs);

      const result = await service.getHandymanForReview(profileId, adminUserId);

      expect(mockProfileRepo.findWithDocuments).toHaveBeenCalledWith(profileId);
      // Bug #17: the raw key never leaves the service, a fresh signed URL does.
      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).not.toHaveProperty('fileKey');
      expect(result.documents[0].fileUrl).toBe(
        `https://files.test/${mockDocument.fileKey}?signed=1`,
      );
      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: adminUserId,
          action: 'DOCUMENT_ACCESS',
          entity: 'HandymanDocument',
          entityId: mockDocument.id,
        }),
      );
    });

    it('still returns the signed document when the audit insert fails — a read must not 500 on a logging failure', async () => {
      const profileWithDocs = { ...mockProfile, documents: [mockDocument] };
      mockProfileRepo.findWithDocuments.mockResolvedValue(profileWithDocs);
      mockAuditService.log.mockRejectedValueOnce(new Error('db unavailable'));

      const result = await service.getHandymanForReview(profileId, adminUserId);

      expect(result.documents[0].fileUrl).toBe(
        `https://files.test/${mockDocument.fileKey}?signed=1`,
      );
    });

    it('should throw ResourceNotFoundException when not found', async () => {
      mockProfileRepo.findWithDocuments.mockResolvedValue(null);

      await expect(service.getHandymanForReview('nonexistent', adminUserId)).rejects.toThrow(
        ResourceNotFoundException,
      );
    });
  });

  describe('decision result is read inside the lock', () => {
    it.each(['approve', 'reject'])(
      '%s returns the row its own transaction wrote, not a post-commit reload',
      async (kind) => {
        const written = { ...mockProfile, verificationStatus: VerificationStatus.REJECTED };
        const resubmitted = {
          ...mockProfile,
          verificationStatus: VerificationStatus.DOCUMENTS_SUBMITTED,
        };
        // Third read is inside the lock; a fourth (post-commit) would be the resubmission.
        mockProfileRepo.findById
          .mockResolvedValueOnce(mockProfile)
          .mockResolvedValueOnce(mockProfile)
          .mockResolvedValueOnce(written)
          .mockResolvedValue(resubmitted);
        mockDocumentRepo.findByProfileId.mockResolvedValue([
          { ...mockDocument, id: 'd1', type: 'GOVERNMENT_ID', status: 'APPROVED' },
          { ...mockDocument, id: 'd2', type: 'SELFIE', status: 'APPROVED' },
        ]);
        mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);
        mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);

        const result =
          kind === 'approve'
            ? await service.approveHandyman(profileId, adminUserId, mockProfile.updatedAt)
            : await service.rejectHandyman(
                profileId,
                adminUserId,
                { reason: 'unclear' },
                mockProfile.updatedAt,
              );

        expect(result).toEqual(written);
        expect(mockProfileRepo.findById).toHaveBeenCalledTimes(3);
        expect(mockProfileRepo.findById).toHaveBeenLastCalledWith(profileId, mockTx);
      },
    );
  });

  describe('approveHandyman', () => {
    const approvedDocs = [
      { ...mockDocument, id: 'd1', type: 'GOVERNMENT_ID', status: 'APPROVED' },
      { ...mockDocument, id: 'd2', type: 'SELFIE', status: 'APPROVED' },
    ];

    it('should update to VERIFIED, clear any old rejection reason, and emit event', async () => {
      const verifiedProfile = {
        ...mockProfile,
        verificationStatus: VerificationStatus.VERIFIED,
      };
      mockProfileRepo.findById
        .mockResolvedValueOnce(mockProfile) // pre-lock read
        .mockResolvedValueOnce(mockProfile) // re-read under the lock
        .mockResolvedValueOnce(verifiedProfile); // reload
      mockDocumentRepo.findByProfileId.mockResolvedValue(approvedDocs);
      mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);

      const result = await service.approveHandyman(profileId, adminUserId, mockProfile.updatedAt);

      expect(result).toEqual(verifiedProfile);
      expect(mockProfileRepo.transitionVerificationStatus).toHaveBeenCalledWith(
        profileId,
        [VerificationStatus.DOCUMENTS_SUBMITTED],
        VerificationStatus.VERIFIED,
        adminUserId,
        null,
        mockProfile.updatedAt,
        mockTx,
      );
      expect(mockPrisma.withProfileLock).toHaveBeenCalledWith(profileId, expect.any(Function));
      expect(mockDocumentRepo.findByProfileId).toHaveBeenCalledWith(profileId, mockTx);
      expect(mockEventEmitter.emit).toHaveBeenCalledWith(
        EVENTS.HANDYMAN_VERIFIED,
        expect.objectContaining({
          userId: handymanUserId,
          handymanProfileId: profileId,
          email: mockUser.email,
          username: mockUser.username,
        }),
      );
    });

    it('refuses to verify when a required document is missing, rejected or still pending', async () => {
      mockProfileRepo.findById.mockResolvedValue(mockProfile);

      for (const docs of [
        [approvedDocs[0]],
        [approvedDocs[0], { ...approvedDocs[1], status: 'REJECTED' }],
        [
          ...approvedDocs,
          { ...mockDocument, id: 'd3', type: 'PROOF_OF_ADDRESS', status: 'PENDING' },
        ],
      ]) {
        mockDocumentRepo.findByProfileId.mockResolvedValue(docs);
        await expect(
          service.approveHandyman(profileId, adminUserId, mockProfile.updatedAt),
        ).rejects.toThrow(BadRequestException);
      }
      expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
      expect(mockEventEmitter.emit).not.toHaveBeenCalled();
    });

    it('loses the race cleanly: no event and no audit when the conditional update matches nothing', async () => {
      mockProfileRepo.findById.mockResolvedValue(mockProfile);
      mockDocumentRepo.findByProfileId.mockResolvedValue(approvedDocs);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);
      mockProfileRepo.transitionVerificationStatus.mockResolvedValue(false);

      await expect(
        service.approveHandyman(profileId, adminUserId, mockProfile.updatedAt),
      ).rejects.toThrow(InvalidVerificationTransitionException);
      expect(mockEventEmitter.emit).not.toHaveBeenCalled();
      expect(mockAuditService.log).not.toHaveBeenCalled();
    });

    it('writes the HANDYMAN_APPROVE audit in the decision transaction, and fails (rolls back, no event) when it cannot', async () => {
      mockProfileRepo.findById.mockResolvedValue(mockProfile);
      mockDocumentRepo.findByProfileId.mockResolvedValue(approvedDocs);
      mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);
      mockAuditService.log.mockRejectedValueOnce(new Error('db unavailable'));

      await expect(
        service.approveHandyman(profileId, adminUserId, mockProfile.updatedAt),
      ).rejects.toThrow('db unavailable');
      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'HANDYMAN_APPROVE', entityId: profileId }),
        mockTx,
      );
      expect(mockEventEmitter.emit).not.toHaveBeenCalled();
    });

    it('approves a resubmission: an old rejected SELFIE beside an approved replacement does not block', async () => {
      mockProfileRepo.findById.mockResolvedValue(mockProfile);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);
      mockDocumentRepo.findByProfileId.mockResolvedValue([
        ...approvedDocs,
        { ...approvedDocs[0], id: 'old-selfie', type: 'SELFIE', status: 'REJECTED' },
      ]);
      mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);

      await expect(
        service.approveHandyman(profileId, adminUserId, mockProfile.updatedAt),
      ).resolves.toBeDefined();
    });

    it('re-validates under the lock: a document rejected after the first read blocks approval', async () => {
      mockProfileRepo.findById.mockResolvedValue(mockProfile);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);
      // Documents as seen under the lock: the ID was rejected by another admin.
      mockDocumentRepo.findByProfileId.mockResolvedValue([
        { ...approvedDocs[0], status: 'REJECTED' },
        approvedDocs[1],
      ]);

      await expect(
        service.approveHandyman(profileId, adminUserId, mockProfile.updatedAt),
      ).rejects.toThrow(BadRequestException);
      expect(mockDocumentRepo.findByProfileId).toHaveBeenCalledWith(profileId, mockTx);
      expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
      expect(mockEventEmitter.emit).not.toHaveBeenCalled();
    });

    it('409s a stale approve: the profile was resubmitted after the admin loaded it', async () => {
      const reviewed = new Date('2026-01-01T00:00:00.000Z');
      mockProfileRepo.findById.mockResolvedValue(mockProfile); // updatedAt != reviewed
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);
      mockDocumentRepo.findByProfileId.mockResolvedValue(approvedDocs);

      await expect(service.approveHandyman(profileId, adminUserId, reviewed)).rejects.toThrow(
        StaleVerificationSubmissionException,
      );
      expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
      expect(mockEventEmitter.emit).not.toHaveBeenCalled();
    });

    it('accepts an approve carrying the current reviewed version', async () => {
      mockProfileRepo.findById.mockResolvedValue(mockProfile);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);
      mockDocumentRepo.findByProfileId.mockResolvedValue(approvedDocs);
      mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);

      await service.approveHandyman(profileId, adminUserId, new Date(mockProfile.updatedAt));

      expect(mockProfileRepo.transitionVerificationStatus).toHaveBeenCalledWith(
        profileId,
        [VerificationStatus.DOCUMENTS_SUBMITTED],
        VerificationStatus.VERIFIED,
        adminUserId,
        null,
        mockProfile.updatedAt,
        mockTx,
      );
    });

    describe('without reviewedUpdatedAt (admin client predates it)', () => {
      it('still approves under the lock, bound to the version read there', async () => {
        mockProfileRepo.findById.mockResolvedValue(mockProfile);
        mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);
        mockDocumentRepo.findByProfileId.mockResolvedValue(approvedDocs);
        mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);

        await service.approveHandyman(profileId, adminUserId);

        expect(mockPrisma.withProfileLock).toHaveBeenCalledWith(profileId, expect.any(Function));
        expect(mockProfileRepo.transitionVerificationStatus).toHaveBeenCalledWith(
          profileId,
          [VerificationStatus.DOCUMENTS_SUBMITTED],
          VerificationStatus.VERIFIED,
          adminUserId,
          null,
          mockProfile.updatedAt,
          mockTx,
        );
      });

      it('still enforces the required documents', async () => {
        mockProfileRepo.findById.mockResolvedValue(mockProfile);
        mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);
        mockDocumentRepo.findByProfileId.mockResolvedValue([approvedDocs[0]]);

        await expect(service.approveHandyman(profileId, adminUserId)).rejects.toThrow(
          BadRequestException,
        );
        expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
      });

      it('refuses when the profile left review before the lock was taken', async () => {
        mockProfileRepo.findById
          .mockResolvedValueOnce(mockProfile) // pre-lock read: under review
          .mockResolvedValueOnce({
            ...mockProfile,
            verificationStatus: VerificationStatus.REJECTED,
          });
        mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);

        await expect(service.approveHandyman(profileId, adminUserId)).rejects.toThrow(
          InvalidVerificationTransitionException,
        );
        expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
        expect(mockEventEmitter.emit).not.toHaveBeenCalled();
      });
    });

    it('should throw ResourceNotFoundException when profile not found', async () => {
      mockProfileRepo.findById.mockResolvedValue(null);

      await expect(
        service.approveHandyman('nonexistent', adminUserId, mockProfile.updatedAt),
      ).rejects.toThrow(ResourceNotFoundException);
    });

    it('should throw InvalidVerificationTransitionException on invalid status', async () => {
      const unverifiedProfile = {
        ...mockProfile,
        verificationStatus: VerificationStatus.UNVERIFIED,
      };
      mockProfileRepo.findById.mockResolvedValue(unverifiedProfile);

      await expect(
        service.approveHandyman(profileId, adminUserId, mockProfile.updatedAt),
      ).rejects.toThrow(InvalidVerificationTransitionException);
    });

    it('should throw when profile is already VERIFIED', async () => {
      const verifiedProfile = {
        ...mockProfile,
        verificationStatus: VerificationStatus.VERIFIED,
      };
      mockProfileRepo.findById.mockResolvedValue(verifiedProfile);

      await expect(
        service.approveHandyman(profileId, adminUserId, mockProfile.updatedAt),
      ).rejects.toThrow(InvalidVerificationTransitionException);
    });
  });

  describe('rejectHandyman', () => {
    it('should update to REJECTED with reason and emit event', async () => {
      const rejectedProfile = {
        ...mockProfile,
        verificationStatus: VerificationStatus.REJECTED,
        submittedAt: new Date('2026-01-10T09:00:00.000Z'),
        updatedAt: new Date(mockProfile.updatedAt.getTime() + 1000),
      };
      const dto = { reason: 'Documents are unclear' };

      mockProfileRepo.findById
        .mockResolvedValueOnce(mockProfile)
        .mockResolvedValueOnce(mockProfile)
        .mockResolvedValueOnce(rejectedProfile);
      mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);

      const result = await service.rejectHandyman(
        profileId,
        adminUserId,
        dto,
        mockProfile.updatedAt,
      );

      expect(result).toEqual(rejectedProfile);
      expect(mockProfileRepo.transitionVerificationStatus).toHaveBeenCalledWith(
        profileId,
        [VerificationStatus.DOCUMENTS_SUBMITTED],
        VerificationStatus.REJECTED,
        adminUserId,
        dto.reason,
        mockProfile.updatedAt,
        mockTx,
      );
      expect(mockEventEmitter.emit).toHaveBeenCalledWith(
        EVENTS.HANDYMAN_REJECTED,
        expect.objectContaining({
          userId: handymanUserId,
          handymanProfileId: profileId,
          email: mockUser.email,
          username: mockUser.username,
          reason: dto.reason,
          // The submission decided, so a notice delivered after a resubmit is withheld.
          submittedAt: rejectedProfile.submittedAt,
        }),
      );
    });

    it('409s a stale reject: the admin reviewed an older submission than the current one', async () => {
      mockProfileRepo.findById.mockResolvedValue(mockProfile);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);

      await expect(
        service.rejectHandyman(
          profileId,
          adminUserId,
          { reason: 'old page' },
          new Date('2026-01-01T00:00:00.000Z'),
        ),
      ).rejects.toThrow(StaleVerificationSubmissionException);
      expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
      expect(mockEventEmitter.emit).not.toHaveBeenCalled();
    });

    it('should throw ResourceNotFoundException when profile not found', async () => {
      mockProfileRepo.findById.mockResolvedValue(null);

      await expect(
        service.rejectHandyman(
          'nonexistent',
          adminUserId,
          { reason: 'test' },
          mockProfile.updatedAt,
        ),
      ).rejects.toThrow(ResourceNotFoundException);
    });

    it('should throw InvalidVerificationTransitionException on invalid status', async () => {
      const profileComplete = {
        ...mockProfile,
        verificationStatus: VerificationStatus.PROFILE_COMPLETE,
      };
      mockProfileRepo.findById.mockResolvedValue(profileComplete);

      await expect(
        service.rejectHandyman(profileId, adminUserId, { reason: 'test' }, mockProfile.updatedAt),
      ).rejects.toThrow(InvalidVerificationTransitionException);
    });

    it('loses the race cleanly: no event when the conditional update matches nothing', async () => {
      mockProfileRepo.findById.mockResolvedValue(mockProfile);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);
      mockProfileRepo.transitionVerificationStatus.mockResolvedValue(false);

      await expect(
        service.rejectHandyman(profileId, adminUserId, { reason: 'test' }, mockProfile.updatedAt),
      ).rejects.toThrow(InvalidVerificationTransitionException);
      expect(mockEventEmitter.emit).not.toHaveBeenCalled();
    });

    it('should throw when profile is already REJECTED', async () => {
      const rejectedProfile = {
        ...mockProfile,
        verificationStatus: VerificationStatus.REJECTED,
      };
      mockProfileRepo.findById.mockResolvedValue(rejectedProfile);

      await expect(
        service.rejectHandyman(profileId, adminUserId, { reason: 'test' }, mockProfile.updatedAt),
      ).rejects.toThrow(InvalidVerificationTransitionException);
    });
  });

  describe('getPendingHandymen', () => {
    it('lists the oldest submission first', async () => {
      mockPrisma.handymanProfile.findMany.mockResolvedValue([]);
      mockPrisma.handymanProfile.count.mockResolvedValue(0);

      await service.getPendingHandymen({ page: 1, limit: 10, skip: 0 } as PaginationDto);

      expect(mockPrisma.handymanProfile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ submittedAt: { sort: 'asc', nulls: 'first' } }, { updatedAt: 'asc' }],
        }),
      );
    });
  });

  describe('reviewDocument', () => {
    beforeEach(() => {
      mockProfileRepo.findById.mockResolvedValue(mockProfile);
    });

    it('should update document status to APPROVED', async () => {
      const dto = { status: 'APPROVED' as const, reviewedUpdatedAt: REVIEWED };
      const updatedDoc = { ...mockDocument, status: 'APPROVED', reviewedAt: new Date() };

      mockDocumentRepo.findById.mockResolvedValue(mockDocument);
      mockDocumentRepo.update.mockResolvedValue(updatedDoc);
      mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);

      const result = await service.reviewDocument(profileId, 'doc-1', adminUserId, dto);

      expect(result).not.toHaveProperty('fileKey');
      expect(result.fileUrl).toBe(`https://files.test/${updatedDoc.fileKey}?signed=1`);
      expect(mockDocumentRepo.update).toHaveBeenCalledWith(
        'doc-1',
        {
          status: 'APPROVED',
          rejectionReason: null,
          reviewedBy: { connect: { id: adminUserId } },
          reviewedAt: expect.any(Date),
        },
        mockTx,
      );
      // Both the decision and the resulting document access are logged —
      // separately, so a query by action type finds either (finding from
      // review). The decision's row is written in the review's transaction.
      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'DOCUMENT_REVIEW', entityId: 'doc-1' }),
        mockTx,
      );
      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'DOCUMENT_ACCESS', entityId: 'doc-1' }),
      );
    });

    it('still returns the signed document when the access-audit insert fails', async () => {
      const dto = { status: 'APPROVED' as const, reviewedUpdatedAt: REVIEWED };
      const updatedDoc = { ...mockDocument, status: 'APPROVED', reviewedAt: new Date() };

      mockDocumentRepo.findById.mockResolvedValue(mockDocument);
      mockDocumentRepo.update.mockResolvedValue(updatedDoc);
      mockAuditService.log.mockImplementation((entry: { action: string }) =>
        entry.action === 'DOCUMENT_ACCESS'
          ? Promise.reject(new Error('db unavailable'))
          : Promise.resolve(undefined),
      );

      const result = await service.reviewDocument(profileId, 'doc-1', adminUserId, dto);

      expect(result.fileUrl).toBe(`https://files.test/${updatedDoc.fileKey}?signed=1`);
    });

    it('signs the URL inside the review transaction, so a signing failure fails the review', async () => {
      const dto = { status: 'APPROVED' as const, reviewedUpdatedAt: REVIEWED };
      mockDocumentRepo.findById.mockResolvedValue(mockDocument);
      mockDocumentRepo.update.mockResolvedValue({ ...mockDocument, status: 'APPROVED' });
      let inLock = false;
      let signedInLock: boolean | undefined;
      mockPrisma.withProfileLock.mockImplementationOnce(
        async (_id: string, fn: (tx: unknown) => Promise<unknown>) => {
          inLock = true;
          try {
            return await fn(mockTx);
          } finally {
            inLock = false;
          }
        },
      );
      mockStorage.getSignedUrl.mockImplementationOnce(async () => {
        signedInLock = inLock;
        throw new Error('signer down');
      });

      await expect(service.reviewDocument(profileId, 'doc-1', adminUserId, dto)).rejects.toThrow(
        'signer down',
      );
      expect(signedInLock).toBe(true);
      // Thrown before the version bump: the whole review rolls back.
      expect(mockProfileRepo.bumpVersion).not.toHaveBeenCalled();
    });

    it('should update document status to REJECTED with reason', async () => {
      const dto = {
        status: 'REJECTED' as const,
        rejectionReason: 'Blurry image',
        reviewedUpdatedAt: REVIEWED,
      };
      const updatedDoc = {
        ...mockDocument,
        status: 'REJECTED',
        rejectionReason: 'Blurry image',
        reviewedAt: new Date(),
      };

      mockDocumentRepo.findById.mockResolvedValue(mockDocument);
      mockDocumentRepo.update.mockResolvedValue(updatedDoc);
      mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);

      const result = await service.reviewDocument(profileId, 'doc-1', adminUserId, dto);

      expect(result).not.toHaveProperty('fileKey');
      expect(result.fileUrl).toBe(`https://files.test/${updatedDoc.fileKey}?signed=1`);
      expect(mockDocumentRepo.update).toHaveBeenCalledWith(
        'doc-1',
        {
          status: 'REJECTED',
          rejectionReason: 'Blurry image',
          reviewedBy: { connect: { id: adminUserId } },
          reviewedAt: expect.any(Date),
        },
        mockTx,
      );
    });

    describe('rejecting a required document while the profile is under review', () => {
      const dto = {
        status: 'REJECTED' as const,
        rejectionReason: 'Unreadable',
        reviewedUpdatedAt: REVIEWED,
      };
      const rejectedDoc = (type: string) => ({
        ...mockDocument,
        type,
        status: 'REJECTED',
        rejectionReason: 'Unreadable',
        reviewedAt: new Date(),
      });

      it('sends the profile back with the document reason so the handyman can replace it', async () => {
        const committed = {
          ...mockProfile,
          verificationStatus: VerificationStatus.REJECTED,
          submittedAt: new Date('2026-01-10T09:00:00.000Z'),
          updatedAt: new Date(mockProfile.updatedAt.getTime() + 1000),
        };
        mockDocumentRepo.findById.mockResolvedValue(mockDocument);
        mockDocumentRepo.update.mockResolvedValue(rejectedDoc('GOVERNMENT_ID'));
        mockProfileRepo.findById
          .mockResolvedValueOnce(mockProfile) // under the lock
          .mockResolvedValueOnce(committed); // after the transition
        mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);
        mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);

        await service.reviewDocument(profileId, 'doc-1', adminUserId, dto);

        expect(mockProfileRepo.transitionVerificationStatus).toHaveBeenCalledWith(
          profileId,
          [VerificationStatus.DOCUMENTS_SUBMITTED],
          VerificationStatus.REJECTED,
          adminUserId,
          'Unreadable',
          mockProfile.updatedAt,
          mockTx,
        );
        expect(mockPrisma.withProfileLock).toHaveBeenCalledWith(profileId, expect.any(Function));
        expect(mockEventEmitter.emit).toHaveBeenCalledWith(
          EVENTS.HANDYMAN_REJECTED,
          expect.objectContaining({
            handymanProfileId: profileId,
            reason: 'Unreadable',
            submittedAt: committed.submittedAt,
          }),
        );
        expect(mockAuditService.log).toHaveBeenCalledWith(
          expect.objectContaining({ action: 'HANDYMAN_REJECT', entityId: profileId }),
          mockTx,
        );
      });

      it('fails the whole review (so it rolls back) when the DOCUMENT_REVIEW audit write fails', async () => {
        mockDocumentRepo.findById.mockResolvedValue(mockDocument);
        mockDocumentRepo.update.mockResolvedValue(rejectedDoc('GOVERNMENT_ID'));
        mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);
        mockProfileRepo.findById.mockResolvedValue(mockProfile);
        mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);
        mockAuditService.log.mockRejectedValue(new Error('audit down'));

        await expect(service.reviewDocument(profileId, 'doc-1', adminUserId, dto)).rejects.toThrow(
          'audit down',
        );

        // Written inside the locked transaction, before any profile change, so
        // the failure rolls the document update back with it; nothing is
        // notified for a review that did not commit.
        expect(mockAuditService.log).toHaveBeenCalledWith(
          expect.objectContaining({ action: 'DOCUMENT_REVIEW', entityId: 'doc-1' }),
          mockTx,
        );
        expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
        expect(mockEventEmitter.emit).not.toHaveBeenCalled();
      });

      it('without reviewedUpdatedAt, still rejects the profile atomically under the lock', async () => {
        mockDocumentRepo.findById.mockResolvedValue(mockDocument);
        mockDocumentRepo.update.mockResolvedValue(rejectedDoc('GOVERNMENT_ID'));
        mockProfileRepo.findById.mockResolvedValue(mockProfile);
        mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);
        mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);
        const legacy = { status: dto.status, rejectionReason: dto.rejectionReason };

        await service.reviewDocument(profileId, 'doc-1', adminUserId, legacy);

        expect(mockDocumentRepo.update).toHaveBeenCalledWith('doc-1', expect.anything(), mockTx);
        expect(mockProfileRepo.transitionVerificationStatus).toHaveBeenCalledWith(
          profileId,
          [VerificationStatus.DOCUMENTS_SUBMITTED],
          VerificationStatus.REJECTED,
          adminUserId,
          'Unreadable',
          mockProfile.updatedAt,
          mockTx,
        );
      });

      it('without reviewedUpdatedAt, still refuses once the profile is not under review', async () => {
        mockDocumentRepo.findById.mockResolvedValue(mockDocument);
        mockProfileRepo.findById.mockResolvedValue({
          ...mockProfile,
          verificationStatus: VerificationStatus.VERIFIED,
        });
        const legacy = { status: dto.status, rejectionReason: dto.rejectionReason };

        await expect(
          service.reviewDocument(profileId, 'doc-1', adminUserId, legacy),
        ).rejects.toThrow(InvalidVerificationTransitionException);
        expect(mockDocumentRepo.update).not.toHaveBeenCalled();
      });

      it('refuses (409) to act on a submission newer than the one the admin reviewed', async () => {
        mockDocumentRepo.findById.mockResolvedValue(mockDocument);

        await expect(
          service.reviewDocument(profileId, 'doc-1', adminUserId, {
            ...dto,
            reviewedUpdatedAt: '2026-01-01T00:00:00.000Z',
          }),
        ).rejects.toThrow(StaleVerificationSubmissionException);

        expect(mockDocumentRepo.update).not.toHaveBeenCalled();
        expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
        expect(mockEventEmitter.emit).not.toHaveBeenCalled();
      });

      it('fails (rolls back, no notice) when the handyman to notify cannot be looked up', async () => {
        mockDocumentRepo.findById.mockResolvedValue(mockDocument);
        mockDocumentRepo.update.mockResolvedValue(rejectedDoc('GOVERNMENT_ID'));
        mockProfileRepo.findById.mockResolvedValue(mockProfile);
        mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);
        // The transaction client gets its own user mock, so a lookup moved
        // outside the lock (after the commit) would be seen on the other one.
        const txUserLookup = jest.fn().mockRejectedValue(new Error('db unavailable'));
        mockTx.user = { findUniqueOrThrow: txUserLookup };

        await expect(service.reviewDocument(profileId, 'doc-1', adminUserId, dto)).rejects.toThrow(
          'db unavailable',
        );
        // Looked up inside the lock, after the transition was written in the
        // same transaction, so the throw rolls the rejection back.
        expect(txUserLookup).toHaveBeenCalledTimes(1);
        expect(mockPrisma.user.findUniqueOrThrow).not.toHaveBeenCalled();
        expect(mockProfileRepo.transitionVerificationStatus).toHaveBeenCalledWith(
          profileId,
          [VerificationStatus.DOCUMENTS_SUBMITTED],
          VerificationStatus.REJECTED,
          adminUserId,
          'Unreadable',
          mockProfile.updatedAt,
          mockTx,
        );
        expect(mockEventEmitter.emit).not.toHaveBeenCalled();
      });

      it('keeps the profile under review while another PENDING document of that type remains', async () => {
        mockDocumentRepo.findById.mockResolvedValue(mockDocument);
        mockDocumentRepo.update.mockResolvedValue(rejectedDoc('GOVERNMENT_ID'));
        mockProfileRepo.findById.mockResolvedValue(mockProfile);
        mockDocumentRepo.findByProfileId.mockResolvedValue([
          rejectedDoc('GOVERNMENT_ID'),
          { ...mockDocument, id: 'doc-2', status: 'PENDING' },
        ]);

        const result = await service.reviewDocument(profileId, 'doc-1', adminUserId, dto);

        // Read under the lock, in the same transaction as the update.
        expect(mockDocumentRepo.findByProfileId).toHaveBeenCalledWith(profileId, mockTx);
        expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
        expect(mockEventEmitter.emit).not.toHaveBeenCalled();
        // The profile's version still moves, so a concurrent reviewer conflicts.
        expect(mockProfileRepo.bumpVersion).toHaveBeenCalledWith(
          profileId,
          mockProfile.updatedAt,
          mockTx,
        );
        expect(result.profileUpdatedAt).toEqual(new Date(mockProfile.updatedAt.getTime() + 1));
      });

      const SUBMITTED_AT = new Date('2026-01-10T09:00:00.000Z');
      const submittedProfile = { ...mockProfile, submittedAt: SUBMITTED_AT };

      it('keeps the profile under review while another document of that type was APPROVED in this submission', async () => {
        mockDocumentRepo.findById.mockResolvedValue(mockDocument);
        mockDocumentRepo.update.mockResolvedValue(rejectedDoc('GOVERNMENT_ID'));
        mockProfileRepo.findById.mockResolvedValue(submittedProfile);
        mockDocumentRepo.findByProfileId.mockResolvedValue([
          rejectedDoc('GOVERNMENT_ID'),
          {
            ...mockDocument,
            id: 'doc-2',
            status: 'APPROVED',
            reviewedAt: new Date(SUBMITTED_AT.getTime() + 60_000),
          },
        ]);

        // Same outcome as reviewing the duplicates in the other order.
        await service.reviewDocument(profileId, 'doc-1', adminUserId, dto);

        expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
        expect(mockEventEmitter.emit).not.toHaveBeenCalled();
        expect(mockProfileRepo.bumpVersion).toHaveBeenCalled();
      });

      it('rejects the profile when the only other document of that type was APPROVED for an earlier submission', async () => {
        mockDocumentRepo.findById.mockResolvedValue(mockDocument);
        mockDocumentRepo.update.mockResolvedValue(rejectedDoc('GOVERNMENT_ID'));
        mockProfileRepo.findById.mockResolvedValue(submittedProfile);
        mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);
        mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);
        mockDocumentRepo.findByProfileId.mockResolvedValue([
          rejectedDoc('GOVERNMENT_ID'),
          {
            ...mockDocument,
            id: 'doc-2',
            status: 'APPROVED',
            reviewedAt: new Date(SUBMITTED_AT.getTime() - 60_000),
          },
        ]);

        await service.reviewDocument(profileId, 'doc-1', adminUserId, dto);

        expect(mockProfileRepo.transitionVerificationStatus).toHaveBeenCalledWith(
          profileId,
          [VerificationStatus.DOCUMENTS_SUBMITTED],
          VerificationStatus.REJECTED,
          adminUserId,
          'Unreadable',
          mockProfile.updatedAt,
          mockTx,
        );
        expect(mockEventEmitter.emit).toHaveBeenCalledWith(
          EVENTS.HANDYMAN_REJECTED,
          expect.objectContaining({ handymanProfileId: profileId }),
        );
      });

      describe('on a profile queued before submittedAt existed (null)', () => {
        // In-memory profile and documents, so two reviews run back to back see
        // what the first one wrote, as they would against the database.
        const LEGACY_UPDATED_AT = new Date(Date.now() - 86_400_000);
        type Doc = typeof mockDocument & { reviewedAt: Date | null; rejectionReason?: string };
        let profile: Omit<typeof mockProfile, 'verificationStatus'> & {
          verificationStatus: VerificationStatus;
        };
        let docs: Doc[];

        beforeEach(() => {
          profile = { ...mockProfile, submittedAt: null, updatedAt: LEGACY_UPDATED_AT };
          docs = [
            { ...mockDocument, id: 'id-a', reviewedAt: null },
            { ...mockDocument, id: 'id-b', reviewedAt: null },
          ];
          mockProfileRepo.findById.mockImplementation(async () => profile);
          mockProfileRepo.bumpVersion.mockImplementation(
            async (_id: string, previous: Date, _tx: unknown, legacySubmittedAt?: Date) => {
              profile = {
                ...profile,
                updatedAt: new Date(previous.getTime() + 1),
                submittedAt: legacySubmittedAt ?? profile.submittedAt,
              };
              return profile;
            },
          );
          mockProfileRepo.transitionVerificationStatus.mockImplementation(async () => {
            profile = { ...profile, verificationStatus: VerificationStatus.REJECTED };
            return true;
          });
          mockDocumentRepo.findById.mockImplementation(
            async (id: string) => docs.find((d) => d.id === id) ?? null,
          );
          mockDocumentRepo.findByProfileId.mockImplementation(async () => docs);
          mockDocumentRepo.update.mockImplementation(async (id: string, data: Partial<Doc>) => {
            const { status, rejectionReason, reviewedAt } = data;
            docs = docs.map((d) =>
              d.id === id ? ({ ...d, status, rejectionReason, reviewedAt } as Doc) : d,
            );
            return docs.find((d) => d.id === id);
          });
          mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);
        });

        const review = async (
          docId: string,
          status: 'APPROVED' | 'REJECTED',
        ): Promise<{ profileUpdatedAt: Date }> =>
          service.reviewDocument(profileId, docId, adminUserId, {
            status,
            ...(status === 'REJECTED' ? { rejectionReason: 'Unreadable' } : {}),
            reviewedUpdatedAt: profile.updatedAt.toISOString(),
          });

        it('approve one ID then reject its duplicate: the profile stays under review', async () => {
          await review('id-a', 'APPROVED');
          // The first review recorded the submission boundary: the profile's
          // version before any of this submission's reviews.
          expect(mockProfileRepo.bumpVersion).toHaveBeenCalledWith(
            profileId,
            LEGACY_UPDATED_AT,
            mockTx,
            LEGACY_UPDATED_AT,
          );
          expect(profile.submittedAt).toEqual(LEGACY_UPDATED_AT);

          await review('id-b', 'REJECTED');

          expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
          expect(mockEventEmitter.emit).not.toHaveBeenCalled();
          expect(profile.verificationStatus).toBe(VerificationStatus.DOCUMENTS_SUBMITTED);
          // The boundary is recorded once, not moved by later reviews.
          expect(mockProfileRepo.bumpVersion).toHaveBeenLastCalledWith(
            profileId,
            expect.any(Date),
            mockTx,
          );
          expect(profile.submittedAt).toEqual(LEGACY_UPDATED_AT);
        });

        it('reject one ID then approve its duplicate: the same outcome', async () => {
          await review('id-b', 'REJECTED');
          expect(profile.submittedAt).toEqual(LEGACY_UPDATED_AT);

          await review('id-a', 'APPROVED');

          expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
          expect(mockEventEmitter.emit).not.toHaveBeenCalled();
          expect(profile.verificationStatus).toBe(VerificationStatus.DOCUMENTS_SUBMITTED);
        });

        it('still rejects the profile when the duplicate was APPROVED for an earlier submission', async () => {
          docs = [
            docs[0],
            {
              ...docs[1],
              id: 'id-old',
              status: 'APPROVED',
              reviewedAt: new Date(LEGACY_UPDATED_AT.getTime() - 60_000),
            },
          ];

          await review('id-a', 'REJECTED');

          expect(mockProfileRepo.transitionVerificationStatus).toHaveBeenCalledTimes(1);
          expect(mockProfileRepo.bumpVersion).not.toHaveBeenCalled();
          expect(mockEventEmitter.emit).toHaveBeenCalledWith(
            EVENTS.HANDYMAN_REJECTED,
            expect.objectContaining({ handymanProfileId: profileId, submittedAt: null }),
          );
        });
      });

      it('returns the version token and sends the rejection notice without waiting for the access-audit write', async () => {
        mockDocumentRepo.findById.mockResolvedValue(mockDocument);
        mockDocumentRepo.update.mockResolvedValue(rejectedDoc('GOVERNMENT_ID'));
        mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);
        mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);
        // The best-effort DOCUMENT_ACCESS write hangs (it has no statement timeout).
        mockAuditService.log.mockImplementation((entry: { action: string }) =>
          entry.action === 'DOCUMENT_ACCESS' ? new Promise(() => undefined) : Promise.resolve(),
        );

        // Resolves although the access-audit write never settles (a hang here
        // fails the test on its timeout).
        const result = await service.reviewDocument(profileId, 'doc-1', adminUserId, dto);

        expect(result.profileUpdatedAt).toBeInstanceOf(Date);
        expect(mockAuditService.log).toHaveBeenCalledWith(
          expect.objectContaining({ action: 'DOCUMENT_ACCESS', entityId: 'doc-1' }),
        );
        expect(mockEventEmitter.emit).toHaveBeenCalledWith(
          EVENTS.HANDYMAN_REJECTED,
          expect.objectContaining({ handymanProfileId: profileId, reason: 'Unreadable' }),
        );
      });

      it('rejects the profile when the other documents of that type are rejected or of another type', async () => {
        mockDocumentRepo.findById.mockResolvedValue(mockDocument);
        mockDocumentRepo.update.mockResolvedValue(rejectedDoc('GOVERNMENT_ID'));
        mockProfileRepo.findById.mockResolvedValue(mockProfile);
        mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);
        mockPrisma.user.findUniqueOrThrow.mockResolvedValue(mockUser);
        mockDocumentRepo.findByProfileId.mockResolvedValue([
          rejectedDoc('GOVERNMENT_ID'),
          { ...rejectedDoc('GOVERNMENT_ID'), id: 'doc-2' },
          { ...mockDocument, id: 'doc-3', type: 'SELFIE', status: 'APPROVED' },
        ]);

        await service.reviewDocument(profileId, 'doc-1', adminUserId, dto);

        expect(mockProfileRepo.transitionVerificationStatus).toHaveBeenCalledTimes(1);
        expect(mockEventEmitter.emit).toHaveBeenCalledWith(
          EVENTS.HANDYMAN_REJECTED,
          expect.anything(),
        );
      });

      it('leaves the profile alone for an optional document', async () => {
        mockDocumentRepo.findById.mockResolvedValue({ ...mockDocument, type: 'PROOF_OF_ADDRESS' });
        mockDocumentRepo.update.mockResolvedValue(rejectedDoc('PROOF_OF_ADDRESS'));

        await service.reviewDocument(profileId, 'doc-1', adminUserId, dto);

        expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
      });

      it('refuses to review a document once the profile is no longer under review', async () => {
        mockDocumentRepo.findById.mockResolvedValue(mockDocument);
        mockProfileRepo.findById.mockResolvedValue({
          ...mockProfile,
          verificationStatus: VerificationStatus.VERIFIED,
        });

        await expect(service.reviewDocument(profileId, 'doc-1', adminUserId, dto)).rejects.toThrow(
          InvalidVerificationTransitionException,
        );
        expect(mockDocumentRepo.update).not.toHaveBeenCalled();
        expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
      });

      it('fails (so the document update rolls back) when the profile transition does not apply', async () => {
        mockDocumentRepo.findById.mockResolvedValue(mockDocument);
        mockDocumentRepo.update.mockResolvedValue(rejectedDoc('SELFIE'));
        mockProfileRepo.findById.mockResolvedValue(mockProfile);
        mockProfileRepo.transitionVerificationStatus.mockResolvedValue(false);

        await expect(service.reviewDocument(profileId, 'doc-1', adminUserId, dto)).rejects.toThrow(
          StaleVerificationSubmissionException,
        );
        expect(mockEventEmitter.emit).not.toHaveBeenCalled();
      });

      it('does not move the profile when approving a document', async () => {
        mockDocumentRepo.findById.mockResolvedValue(mockDocument);
        mockDocumentRepo.update.mockResolvedValue({ ...mockDocument, status: 'APPROVED' });

        await service.reviewDocument(profileId, 'doc-1', adminUserId, {
          status: 'APPROVED',
          reviewedUpdatedAt: REVIEWED,
        });

        expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
      });
    });

    describe('concurrent document reviews', () => {
      it('bumps the profile version inside the lock on an approval and returns it', async () => {
        mockDocumentRepo.findById.mockResolvedValue(mockDocument);
        mockDocumentRepo.update.mockResolvedValue({ ...mockDocument, status: 'APPROVED' });

        const result = await service.reviewDocument(profileId, 'doc-1', adminUserId, {
          status: 'APPROVED',
          reviewedUpdatedAt: REVIEWED,
        });

        expect(mockProfileRepo.bumpVersion).toHaveBeenCalledWith(
          profileId,
          mockProfile.updatedAt,
          mockTx,
        );
        expect(result.profileUpdatedAt.getTime()).toBeGreaterThan(mockProfile.updatedAt.getTime());
      });

      it('409s a second admin who reviewed the same version once the first review committed', async () => {
        // Admin A and admin B both loaded the profile at REVIEWED. A's review
        // commits (bumping the version); B's runs next under the lock and reads
        // the bumped row.
        let current: typeof mockProfile = mockProfile;
        mockProfileRepo.findById.mockImplementation(async () => current);
        mockProfileRepo.bumpVersion.mockImplementation(async (_id: string, previous: Date) => {
          current = { ...current, updatedAt: new Date(previous.getTime() + 1) };
          return current;
        });
        mockDocumentRepo.findById.mockImplementation(async (id: string) => ({
          ...mockDocument,
          id,
        }));
        mockDocumentRepo.update.mockImplementation(async (id: string) => ({
          ...mockDocument,
          id,
          status: 'APPROVED',
        }));

        await service.reviewDocument(profileId, 'doc-1', 'admin-a', {
          status: 'APPROVED',
          reviewedUpdatedAt: REVIEWED,
        });

        await expect(
          service.reviewDocument(profileId, 'doc-2', 'admin-b', {
            status: 'APPROVED',
            reviewedUpdatedAt: REVIEWED,
          }),
        ).rejects.toThrow(StaleVerificationSubmissionException);
        expect(mockDocumentRepo.update).toHaveBeenCalledTimes(1);
      });
    });

    it('should throw ResourceNotFoundException when document not found', async () => {
      mockDocumentRepo.findById.mockResolvedValue(null);

      await expect(
        service.reviewDocument(profileId, 'nonexistent', adminUserId, {
          status: 'APPROVED' as const,
          reviewedUpdatedAt: REVIEWED,
        }),
      ).rejects.toThrow(ResourceNotFoundException);
    });

    it('should throw ResourceNotFoundException when document belongs to different profile', async () => {
      const wrongProfileDoc = { ...mockDocument, handymanProfileId: 'other-profile' };
      mockDocumentRepo.findById.mockResolvedValue(wrongProfileDoc);

      await expect(
        service.reviewDocument(profileId, 'doc-1', adminUserId, {
          status: 'APPROVED' as const,
          reviewedUpdatedAt: REVIEWED,
        }),
      ).rejects.toThrow(ResourceNotFoundException);
    });
  });
});
