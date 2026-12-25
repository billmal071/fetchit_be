import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ApplicationStatus, ServiceRequestStatus, VerificationStatus } from '@prisma/client';
import { HandymanService } from './handyman.service';
import { HandymanServiceRequestQueryDto } from './dto';
import { PaginationDto } from '@common/dto/pagination.dto';
import {
  HANDYMAN_PROFILE_REPOSITORY,
  HANDYMAN_DOCUMENT_REPOSITORY,
  SERVICE_REQUEST_REPOSITORY,
  SERVICE_REQUEST_APPLICATION_REPOSITORY,
} from '@/database/repositories';
import { PrismaService } from '@/database/prisma.service';
import { StorageService } from '@/storage';
import { EVENTS } from '@common/constants';
import {
  HandymanProfileNotFoundException,
  HandymanNotVerifiedException,
  InvalidVerificationTransitionException,
  DuplicateApplicationException,
  ServiceRequestNotOpenException,
  ResourceNotFoundException,
  CategoryNotServicedException,
  ApplicationNotWithdrawableException,
  ServiceRequestStatusChangedException,
} from '@common/exceptions/domain.exception';
import { BadRequestException, ForbiddenException } from '@common/exceptions/base.exception';

describe('HandymanService', () => {
  let service: HandymanService;
  let mockProfileRepo: Record<string, jest.Mock>;
  let mockDocumentRepo: Record<string, jest.Mock>;
  let mockServiceRequestRepo: Record<string, jest.Mock>;
  let mockApplicationRepo: Record<string, jest.Mock>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let mockPrisma: any;
  const mockTx = { __tx: true, handymanProfile: { update: jest.fn() } };
  let mockEventEmitter: { emit: jest.Mock };
  let mockStorage: Record<string, jest.Mock>;

  const userId = 'user-1';
  const profileId = 'profile-1';

  const mockProfile = {
    id: profileId,
    userId,
    bio: 'Experienced plumber',
    location: 'Lagos',
    latitude: 6.5,
    longitude: 3.4,
    hourlyRate: 5000,
    yearsOfExperience: 5,
    verificationStatus: VerificationStatus.UNVERIFIED,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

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

  const mockServiceRequest = {
    id: 'req-1',
    customerId: 'customer-1',
    assignedHandymanId: profileId,
    status: ServiceRequestStatus.ASSIGNED,
    title: 'Fix sink',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(async () => {
    mockTx.handymanProfile.update.mockReset();
    mockProfileRepo = {
      findByUserId: jest.fn(),
      findByUserIdWithDetails: jest.fn(),
      ensureByUserId: jest.fn(),
      ensureByUserIdWithDetails: jest.fn(),
      findById: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      transitionVerificationStatus: jest.fn(),
    };

    mockDocumentRepo = {
      findById: jest.fn(),
      findByProfileId: jest.fn(),
      count: jest.fn(),
      countByFileKey: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      deleteByIdAndProfileId: jest.fn(),
    };

    mockServiceRequestRepo = {
      findById: jest.fn(),
      countByHandymanAndStatus: jest.fn(),
      update: jest.fn(),
    };

    mockApplicationRepo = {
      findById: jest.fn(),
      findExisting: jest.fn(),
      findByHandymanProfileId: jest.fn(),
      create: jest.fn(),
    };

    mockPrisma = {
      user: { findUniqueOrThrow: jest.fn() },
      handymanProfile: { update: jest.fn() },
      serviceRequest: {
        findMany: jest.fn(),
        count: jest.fn(),
        updateMany: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findUnique: jest.fn(),
      },
      // Defaults to "yes, serviced" so every pre-existing applyToRequest test
      // (written before bug #8's guard existed) keeps passing unless a test
      // explicitly overrides it to exercise the guard.
      handymanProfileCategory: { findUnique: jest.fn().mockResolvedValue({ categoryId: 'cat-1' }) },
      serviceRequestApplication: {
        create: jest.fn(),
        updateMany: jest.fn(),
        findUniqueOrThrow: jest.fn(),
      },
      // applyToRequest's re-check-then-create runs inside a transaction;
      // default to invoking the callback with `tx === mockPrisma` so every
      // pre-existing test (written before that re-check existed) keeps
      // passing unless a test overrides this to exercise the race.
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(mockPrisma)),
      // Per-profile KYC lock: runs the callback with a sentinel tx so tests can
      // assert repos were called inside it.
      withProfileLock: jest.fn((_id: string, fn: (tx: unknown) => unknown) => fn(mockTx)),
    };

    mockEventEmitter = { emit: jest.fn() };

    mockStorage = {
      upload: jest.fn().mockImplementation(async ({ key, contentType }) => ({
        key,
        url: `https://files.test/${key}`,
        size: 4,
        contentType,
      })),
      delete: jest.fn().mockResolvedValue(undefined),
      getUrl: jest.fn((key: string) => `https://files.test/${key}`),
      getSignedUrl: jest.fn(async (key: string) => `https://files.test/${key}?signed=1`),
      getProviderName: jest.fn(() => 'stub'),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        HandymanService,
        { provide: HANDYMAN_PROFILE_REPOSITORY, useValue: mockProfileRepo },
        { provide: HANDYMAN_DOCUMENT_REPOSITORY, useValue: mockDocumentRepo },
        { provide: SERVICE_REQUEST_REPOSITORY, useValue: mockServiceRequestRepo },
        { provide: SERVICE_REQUEST_APPLICATION_REPOSITORY, useValue: mockApplicationRepo },
        { provide: PrismaService, useValue: mockPrisma },
        { provide: EventEmitter2, useValue: mockEventEmitter },
        { provide: StorageService, useValue: mockStorage },
      ],
    }).compile();

    service = module.get<HandymanService>(HandymanService);
  });

  describe('getDashboard', () => {
    it('should return profile and stats', async () => {
      mockProfileRepo.ensureByUserId.mockResolvedValue(mockProfile);
      // Call order: ASSIGNED, IN_PROGRESS, AWAITING_CONFIRMATION (parallel ongoing-status counts), COMPLETED
      mockServiceRequestRepo.countByHandymanAndStatus
        .mockResolvedValueOnce(2) // ASSIGNED
        .mockResolvedValueOnce(1) // IN_PROGRESS
        .mockResolvedValueOnce(4) // AWAITING_CONFIRMATION
        .mockResolvedValueOnce(5); // COMPLETED

      const result = await service.getDashboard(userId);

      expect(result.profile).toEqual(mockProfile);
      expect(result.stats.ongoingCount).toBe(7); // assigned + in_progress + awaiting_confirmation
      expect(result.stats.completedCount).toBe(5);
      expect(mockServiceRequestRepo.countByHandymanAndStatus).toHaveBeenCalledWith(
        profileId,
        ServiceRequestStatus.ASSIGNED,
      );
      expect(mockServiceRequestRepo.countByHandymanAndStatus).toHaveBeenCalledWith(
        profileId,
        ServiceRequestStatus.IN_PROGRESS,
      );
      expect(mockServiceRequestRepo.countByHandymanAndStatus).toHaveBeenCalledWith(
        profileId,
        ServiceRequestStatus.AWAITING_CONFIRMATION,
      );
      expect(mockServiceRequestRepo.countByHandymanAndStatus).toHaveBeenCalledWith(
        profileId,
        ServiceRequestStatus.COMPLETED,
      );
    });

    it('should lazily create a default profile when none exists', async () => {
      const defaultProfile = { ...mockProfile, verificationStatus: VerificationStatus.UNVERIFIED };
      mockProfileRepo.ensureByUserId.mockResolvedValue(defaultProfile);
      mockServiceRequestRepo.countByHandymanAndStatus.mockResolvedValue(0);

      const result = await service.getDashboard(userId);

      expect(mockProfileRepo.ensureByUserId).toHaveBeenCalledWith(userId);
      expect(result.profile).toEqual(defaultProfile);
      expect(result.stats.ongoingCount).toBe(0);
      expect(result.stats.completedCount).toBe(0);
    });
  });

  describe('getProfile', () => {
    it("signs every embedded document's URL and never returns the raw key", async () => {
      // Regression: this embedded list was the second place a raw fileKey
      // reached a client (bug #17) — missed in the first pass because it's
      // reached through GET /handyman/profile, not /handyman/documents.
      const profileWithDocs = { ...mockProfile, documents: [mockDocument] };
      mockProfileRepo.ensureByUserIdWithDetails.mockResolvedValue(profileWithDocs);

      const result = await service.getProfile(userId);

      expect(mockProfileRepo.ensureByUserIdWithDetails).toHaveBeenCalledWith(userId);
      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).not.toHaveProperty('fileKey');
      expect(result.documents[0].fileUrl).toBe(
        `https://files.test/${mockDocument.fileKey}?signed=1`,
      );
    });

    it('should return a lazily-created default profile with no documents when none exists (no 404)', async () => {
      const defaultProfile = {
        ...mockProfile,
        verificationStatus: VerificationStatus.UNVERIFIED,
        documents: [],
      };
      mockProfileRepo.ensureByUserIdWithDetails.mockResolvedValue(defaultProfile);

      const result = await service.getProfile(userId);

      expect(mockProfileRepo.ensureByUserIdWithDetails).toHaveBeenCalledWith(userId);
      expect(result.documents).toEqual([]);
    });
  });

  // Read-only list endpoints must not 404 for a freshly-onboarded handyman
  // who has no profile row yet; they lazily materialize a default profile and
  // return empty results (consistent with getProfile/getDashboard).
  describe('lazy read endpoints for onboarded handyman without a profile', () => {
    const defaultProfile = { ...mockProfile, verificationStatus: VerificationStatus.UNVERIFIED };

    it('getDocuments returns an empty list instead of 404', async () => {
      mockProfileRepo.ensureByUserId.mockResolvedValue(defaultProfile);
      mockDocumentRepo.findByProfileId.mockResolvedValue([]);

      const result = await service.getDocuments(userId);

      expect(mockProfileRepo.ensureByUserId).toHaveBeenCalledWith(userId);
      expect(mockDocumentRepo.findByProfileId).toHaveBeenCalledWith(profileId);
      expect(result).toEqual([]);
    });

    it('getApplications returns an empty list instead of 404', async () => {
      mockProfileRepo.ensureByUserId.mockResolvedValue(defaultProfile);
      mockApplicationRepo.findByHandymanProfileId.mockResolvedValue([]);

      const result = await service.getApplications(userId);

      expect(mockProfileRepo.ensureByUserId).toHaveBeenCalledWith(userId);
      expect(mockApplicationRepo.findByHandymanProfileId).toHaveBeenCalledWith(profileId);
      expect(result).toEqual([]);
    });

    it('getApplications returns applications with their service request attached', async () => {
      const applications = [
        {
          id: 'app-1',
          status: 'ACCEPTED',
          serviceRequest: {
            id: 'req-1',
            status: 'ASSIGNED',
            customer: { id: 'c1', username: 'cust', avatar: null },
          },
        },
        { id: 'app-2', status: 'REJECTED', serviceRequest: { id: 'req-2', status: 'OPEN' } },
      ];
      mockProfileRepo.ensureByUserId.mockResolvedValue(defaultProfile);
      mockApplicationRepo.findByHandymanProfileId.mockResolvedValue(applications);

      const result = await service.getApplications(userId);

      expect(result).toEqual(applications);
      expect(result.map((a) => a.serviceRequest.status)).toEqual(['ASSIGNED', 'OPEN']);
    });

    it('getApplications hides location and the winner once the job went to someone else', async () => {
      const request = (status: string) => ({
        id: 'req',
        status,
        location: '12 Marina, Lagos',
        latitude: 6.5,
        longitude: 3.4,
        assignedHandymanId: 'rival-profile',
      });
      const applications = [
        { id: 'rejected-assigned', status: 'REJECTED', serviceRequest: request('ASSIGNED') },
        { id: 'withdrawn-done', status: 'WITHDRAWN', serviceRequest: request('COMPLETED') },
        { id: 'rejected-reopened', status: 'REJECTED', serviceRequest: request('OPEN') },
        { id: 'pending-open', status: 'PENDING', serviceRequest: request('OPEN') },
        { id: 'accepted', status: 'ACCEPTED', serviceRequest: request('ASSIGNED') },
      ];
      mockProfileRepo.ensureByUserId.mockResolvedValue(defaultProfile);
      mockApplicationRepo.findByHandymanProfileId.mockResolvedValue(applications);

      const [a, b, c, d, e] = await service.getApplications(userId);

      for (const hidden of [a, b]) {
        expect(hidden.serviceRequest).toMatchObject({
          location: '',
          latitude: null,
          longitude: null,
          assignedHandymanId: null,
        });
      }
      for (const visible of [c, d, e]) {
        expect(visible.serviceRequest.location).toBe('12 Marina, Lagos');
      }
      expect(e.serviceRequest.assignedHandymanId).toBe('rival-profile');
    });

    it('getServiceRequests returns an empty page instead of 404', async () => {
      mockProfileRepo.ensureByUserId.mockResolvedValue(defaultProfile);
      mockPrisma.serviceRequest.findMany.mockResolvedValue([]);
      mockPrisma.serviceRequest.count.mockResolvedValue(0);

      const query = Object.assign(new HandymanServiceRequestQueryDto(), { page: 1, limit: 10 });
      const result = await service.getServiceRequests(userId, query);

      expect(mockProfileRepo.ensureByUserId).toHaveBeenCalledWith(userId);
      expect(result.data).toEqual([]);
      expect(result.meta.total).toBe(0);
    });
  });

  describe('completeProfile', () => {
    const dto = {
      bio: 'Experienced plumber',
      location: 'Lagos',
      latitude: 6.5,
      longitude: 3.4,
      hourlyRate: 5000,
      yearsOfExperience: 5,
      categoryIds: ['cat-1', 'cat-2'],
    };

    it('should create new profile with PROFILE_COMPLETE status', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(null);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue({ email: 'test@example.com' });
      const createdProfile = {
        ...mockProfile,
        verificationStatus: VerificationStatus.PROFILE_COMPLETE,
      };
      mockProfileRepo.create.mockResolvedValue(createdProfile);

      const result = await service.completeProfile(userId, dto);

      expect(result).toEqual(createdProfile);
      expect(mockProfileRepo.create).toHaveBeenCalled();
      expect(mockEventEmitter.emit).toHaveBeenCalledWith(
        EVENTS.HANDYMAN_PROFILE_COMPLETED,
        expect.objectContaining({ userId }),
      );
    });

    it('should update existing UNVERIFIED profile', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue({ email: 'test@example.com' });
      const updatedProfile = {
        ...mockProfile,
        verificationStatus: VerificationStatus.PROFILE_COMPLETE,
      };
      mockProfileRepo.findById.mockResolvedValue(mockProfile);
      mockTx.handymanProfile.update.mockResolvedValue(updatedProfile);

      const result = await service.completeProfile(userId, dto);

      expect(result).toEqual(updatedProfile);
      expect(mockPrisma.withProfileLock).toHaveBeenCalledWith(profileId, expect.any(Function));
      expect(mockTx.handymanProfile.update).toHaveBeenCalled();
    });

    it('writes nothing when a submit moved the profile after the unlocked read', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile); // stale: UNVERIFIED
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue({ email: 'test@example.com' });
      mockProfileRepo.findById.mockResolvedValue({
        ...mockProfile,
        verificationStatus: VerificationStatus.DOCUMENTS_SUBMITTED,
      });

      await expect(service.completeProfile(userId, dto)).rejects.toThrow(
        InvalidVerificationTransitionException,
      );
      expect(mockProfileRepo.findById).toHaveBeenCalledWith(profileId, mockTx);
      expect(mockTx.handymanProfile.update).not.toHaveBeenCalled();
      expect(mockEventEmitter.emit).not.toHaveBeenCalled();
    });

    it('should throw on invalid status transition', async () => {
      const verifiedProfile = {
        ...mockProfile,
        verificationStatus: VerificationStatus.VERIFIED,
      };
      mockProfileRepo.findByUserId.mockResolvedValue(verifiedProfile);

      await expect(service.completeProfile(userId, dto)).rejects.toThrow(
        InvalidVerificationTransitionException,
      );
    });
  });

  describe('updateProfile', () => {
    it('updates under the lock when the profile is not under review', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockProfileRepo.findById.mockResolvedValue(mockProfile);
      mockTx.handymanProfile.update.mockResolvedValue({ ...mockProfile, bio: 'new' });

      const result = await service.updateProfile(userId, { bio: 'new' });

      expect(result.bio).toBe('new');
      expect(mockPrisma.withProfileLock).toHaveBeenCalledWith(profileId, expect.any(Function));
      expect(mockTx.handymanProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: profileId }, data: { bio: 'new' } }),
      );
    });

    it('replaces categories when categoryIds are given', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockProfileRepo.findById.mockResolvedValue(mockProfile);
      mockTx.handymanProfile.update.mockResolvedValue(mockProfile);

      await service.updateProfile(userId, { categoryIds: ['cat-1'] });

      expect(mockTx.handymanProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            categories: {
              deleteMany: {},
              create: [{ category: { connect: { id: 'cat-1' } } }],
            },
          },
        }),
      );
    });

    it('refuses (and writes nothing) while the documents are under review, so the admin version is not bumped', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile); // stale read
      mockProfileRepo.findById.mockResolvedValue({
        ...mockProfile,
        verificationStatus: VerificationStatus.DOCUMENTS_SUBMITTED,
      });

      await expect(service.updateProfile(userId, { bio: 'new' })).rejects.toThrow(
        ForbiddenException,
      );
      expect(mockTx.handymanProfile.update).not.toHaveBeenCalled();
    });
  });

  describe('uploadDocumentFile', () => {
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7'), Buffer.alloc(16)]);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

    beforeEach(() => {
      // Status as re-read under the per-profile lock.
      mockProfileRepo.findById.mockResolvedValue(mockProfile);
    });

    it.each([VerificationStatus.DOCUMENTS_SUBMITTED, VerificationStatus.VERIFIED])(
      'refuses an upload while %s',
      async (verificationStatus) => {
        mockProfileRepo.findByUserId.mockResolvedValue({ ...mockProfile, verificationStatus });

        await expect(
          service.uploadDocumentFile(userId, 'SELFIE', {
            buffer: pdf,
            originalname: 'a.pdf',
            mimetype: 'application/pdf',
          }),
        ).rejects.toThrow(ForbiddenException);
        expect(mockStorage.upload).not.toHaveBeenCalled();
      },
    );

    it('writes nothing and cleans up the stored object when a submit won the lock first', async () => {
      // Pre-check saw an editable profile; by the time the upload holds the lock
      // the submit has committed. The row must never be created (so there is
      // nothing to delete from the submitted set), only the new object removed.
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockProfileRepo.findById.mockResolvedValue({
        ...mockProfile,
        verificationStatus: VerificationStatus.DOCUMENTS_SUBMITTED,
      });

      await expect(
        service.uploadDocumentFile(userId, 'SELFIE', {
          buffer: pdf,
          originalname: 'a.pdf',
          mimetype: 'application/pdf',
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(mockPrisma.withProfileLock).toHaveBeenCalledWith(profileId, expect.any(Function));
      expect(mockProfileRepo.findById).toHaveBeenCalledWith(profileId, mockTx);
      expect(mockDocumentRepo.create).not.toHaveBeenCalled();
      expect(mockDocumentRepo.delete).not.toHaveBeenCalled();
      const uploaded = mockStorage.upload.mock.calls[0][0];
      expect(mockStorage.delete).toHaveBeenCalledWith(uploaded.key);
    });

    it('creates the row inside the lock transaction', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockDocumentRepo.create.mockResolvedValue(mockDocument);

      await service.uploadDocumentFile(userId, 'SELFIE', { buffer: png });

      expect(mockDocumentRepo.create).toHaveBeenCalledWith(expect.anything(), mockTx);
      expect(mockStorage.delete).not.toHaveBeenCalled();
    });

    it('sniffs the bytes, generates its own key, and records the document', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockDocumentRepo.create.mockResolvedValue(mockDocument);

      const result = await service.uploadDocumentFile(userId, 'GOVERNMENT_ID', {
        buffer: pdf,
        originalname: 'my id.pdf',
        mimetype: 'application/octet-stream',
      });

      const uploaded = mockStorage.upload.mock.calls[0][0];
      expect(uploaded.contentType).toBe('application/pdf');
      expect(uploaded.key).toMatch(
        new RegExp(`^handyman-documents/${profileId}/government_id/[0-9a-f-]{36}\\.pdf$`),
      );

      expect(mockDocumentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'GOVERNMENT_ID',
          fileKey: uploaded.key,
        }),
        mockTx,
      );

      // Bug #17: the raw key never reaches the response, a signed URL does —
      // and it's minted fresh, not read back from whatever storage returned.
      expect(result).not.toHaveProperty('fileKey');
      expect(result.fileUrl).toBe(`https://files.test/${mockDocument.fileKey}?signed=1`);
    });

    it('never lets a client filename reach the storage key', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockDocumentRepo.create.mockResolvedValue(mockDocument);

      await service.uploadDocumentFile(userId, 'SELFIE', {
        buffer: png,
        originalname: '../../../etc/passwd',
      });

      const uploaded = mockStorage.upload.mock.calls[0][0];
      expect(uploaded.key).not.toContain('..');
      expect(uploaded.key).not.toContain('passwd');
      expect(uploaded.key.endsWith('.png')).toBe(true);
      expect(mockDocumentRepo.create.mock.calls[0][0].fileName).toBe('passwd');
    });

    it('rejects a file whose bytes are not on the allowlist', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);

      await expect(
        service.uploadDocumentFile(userId, 'SELFIE', {
          buffer: Buffer.from('MZ not a document'),
          originalname: 'evil.png',
          mimetype: 'image/png',
        }),
      ).rejects.toThrow(BadRequestException);

      expect(mockStorage.upload).not.toHaveBeenCalled();
    });

    it('rejects a missing or empty file', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);

      await expect(service.uploadDocumentFile(userId, 'SELFIE', undefined)).rejects.toThrow(
        BadRequestException,
      );
      await expect(
        service.uploadDocumentFile(userId, 'SELFIE', { buffer: Buffer.alloc(0) }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws when the handyman has no profile yet', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(null);

      await expect(service.uploadDocumentFile(userId, 'SELFIE', { buffer: png })).rejects.toThrow(
        HandymanProfileNotFoundException,
      );

      expect(mockStorage.upload).not.toHaveBeenCalled();
    });

    it('removes the stored object when the database write fails', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockDocumentRepo.create.mockRejectedValue(new Error('db down'));

      await expect(service.uploadDocumentFile(userId, 'SELFIE', { buffer: png })).rejects.toThrow(
        'db down',
      );

      const uploaded = mockStorage.upload.mock.calls[0][0];
      expect(mockStorage.delete).toHaveBeenCalledWith(uploaded.key);
    });
  });

  describe('uploadDocumentFile commit outcome', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

    // The cleanup after a failed commit is not awaited by the request, so let
    // it run to completion before asserting on what it did.
    const cleanupSettled = async (): Promise<void> => {
      for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    };

    const failCommit = (): void => {
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockProfileRepo.findById.mockResolvedValue(mockProfile);
      mockDocumentRepo.create.mockResolvedValue(mockDocument);
      mockPrisma.withProfileLock.mockImplementationOnce(
        async (_id: string, fn: (tx: unknown) => Promise<unknown>) => {
          await fn(mockTx);
          throw new Error('connection dropped during commit');
        },
      );
    };

    it('keeps the stored object when the row did commit (a row references the key)', async () => {
      failCommit();
      mockDocumentRepo.countByFileKey.mockResolvedValue(1);

      await expect(service.uploadDocumentFile(userId, 'SELFIE', { buffer: png })).rejects.toThrow(
        'connection dropped during commit',
      );
      await cleanupSettled();
      const uploaded = mockStorage.upload.mock.calls[0][0];
      // Checked by file key in a fresh transaction under the same profile lock, so
      // a COMMIT still in flight on the server is waited for, not raced.
      expect(mockPrisma.withProfileLock).toHaveBeenCalledTimes(2);
      expect(mockPrisma.withProfileLock).toHaveBeenLastCalledWith(
        mockProfile.id,
        expect.any(Function),
      );
      expect(mockDocumentRepo.countByFileKey).toHaveBeenCalledWith(uploaded.key, mockTx);
      expect(mockStorage.delete).not.toHaveBeenCalled();
    });

    it('deletes the stored object when no row references it (the commit did not land)', async () => {
      failCommit();
      mockDocumentRepo.countByFileKey.mockResolvedValue(0);

      await expect(service.uploadDocumentFile(userId, 'SELFIE', { buffer: png })).rejects.toThrow(
        'connection dropped during commit',
      );
      await cleanupSettled();
      const uploaded = mockStorage.upload.mock.calls[0][0];
      expect(mockStorage.delete).toHaveBeenCalledWith(uploaded.key);
    });

    it('still surfaces the commit error when that delete fails (best-effort)', async () => {
      failCommit();
      mockDocumentRepo.countByFileKey.mockResolvedValue(0);
      mockStorage.delete.mockRejectedValue(new Error('storage down'));

      await expect(service.uploadDocumentFile(userId, 'SELFIE', { buffer: png })).rejects.toThrow(
        'connection dropped during commit',
      );
      await cleanupSettled();
      expect(mockStorage.delete).toHaveBeenCalledTimes(1);
    });

    it('keeps the stored object when the profile lock for the row check cannot be taken', async () => {
      failCommit();
      mockPrisma.withProfileLock.mockRejectedValueOnce(new Error('lock timeout'));

      await expect(service.uploadDocumentFile(userId, 'SELFIE', { buffer: png })).rejects.toThrow(
        'connection dropped during commit',
      );
      await cleanupSettled();
      expect(mockDocumentRepo.countByFileKey).not.toHaveBeenCalled();
      expect(mockStorage.delete).not.toHaveBeenCalled();
    });

    it('keeps the stored object when the row check itself fails', async () => {
      failCommit();
      mockDocumentRepo.countByFileKey.mockRejectedValue(new Error('db still down'));

      await expect(service.uploadDocumentFile(userId, 'SELFIE', { buffer: png })).rejects.toThrow(
        'connection dropped during commit',
      );
      await cleanupSettled();
      expect(mockStorage.delete).not.toHaveBeenCalled();
    });

    it('surfaces the commit error without waiting for the row check or the storage delete', async () => {
      failCommit();
      // The row check never gets the profile lock: an awaited cleanup would
      // hang the request until the HTTP deadline turned the error into a 408.
      mockPrisma.withProfileLock.mockReturnValueOnce(new Promise(() => undefined));

      await expect(service.uploadDocumentFile(userId, 'SELFIE', { buffer: png })).rejects.toThrow(
        'connection dropped during commit',
      );
      await cleanupSettled();
      expect(mockPrisma.withProfileLock).toHaveBeenCalledTimes(2);
      expect(mockStorage.delete).not.toHaveBeenCalled();
    });
  });

  describe('deleteDocument', () => {
    const profileComplete = {
      ...mockProfile,
      verificationStatus: VerificationStatus.PROFILE_COMPLETE,
    };

    beforeEach(() => {
      mockProfileRepo.findById.mockResolvedValue(profileComplete);
    });

    it('deletes the row and then the stored object', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(profileComplete);
      mockDocumentRepo.findById.mockResolvedValue(mockDocument);
      mockDocumentRepo.deleteByIdAndProfileId.mockResolvedValue(true);

      await service.deleteDocument(userId, 'doc-1');

      expect(mockDocumentRepo.deleteByIdAndProfileId).toHaveBeenCalledWith(
        'doc-1',
        profileId,
        [
          VerificationStatus.UNVERIFIED,
          VerificationStatus.PROFILE_COMPLETE,
          VerificationStatus.REJECTED,
        ],
        mockTx,
      );
      expect(mockPrisma.withProfileLock).toHaveBeenCalledWith(profileId, expect.any(Function));
      expect(mockStorage.delete).toHaveBeenCalledWith(mockDocument.fileKey);
    });

    it('deletes the stored object only after the transaction has committed', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(profileComplete);
      mockDocumentRepo.findById.mockResolvedValue(mockDocument);
      mockDocumentRepo.deleteByIdAndProfileId.mockResolvedValue(true);
      let commit!: () => void;
      const committed = new Promise<void>((resolve) => {
        commit = resolve;
      });
      // Callback runs, then the "commit" is still pending until we release it.
      mockPrisma.withProfileLock.mockImplementationOnce(
        async (_id: string, fn: (tx: unknown) => Promise<unknown>) => {
          const result = await fn(mockTx);
          await committed;
          return result;
        },
      );

      const pending = service.deleteDocument(userId, 'doc-1');
      await new Promise((resolve) => setImmediate(resolve));
      expect(mockDocumentRepo.deleteByIdAndProfileId).toHaveBeenCalled();
      expect(mockStorage.delete).not.toHaveBeenCalled();

      commit();
      await pending;
      expect(mockStorage.delete).toHaveBeenCalledTimes(1);
      expect(mockStorage.delete).toHaveBeenCalledWith(mockDocument.fileKey);
    });

    describe('with a stalled storage delete', () => {
      afterEach(() => jest.useRealTimers());

      it('still succeeds (the row delete committed) once the cleanup time bound passes', async () => {
        jest.useFakeTimers();
        mockProfileRepo.findByUserId.mockResolvedValue(profileComplete);
        mockDocumentRepo.findById.mockResolvedValue(mockDocument);
        mockDocumentRepo.deleteByIdAndProfileId.mockResolvedValue(true);
        mockStorage.delete.mockReturnValue(new Promise(() => undefined)); // never settles
        const errorSpy = jest
          .spyOn((service as unknown as { logger: { error: jest.Mock } }).logger, 'error')
          .mockImplementation(() => undefined);

        const pending = service.deleteDocument(userId, 'doc-1');
        await jest.advanceTimersByTimeAsync(5_000);

        await expect(pending).resolves.toBeUndefined();
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(mockDocument.fileKey));
      });
    });

    it('404s for an unknown document or one owned by someone else, touching nothing', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(profileComplete);

      mockDocumentRepo.findById.mockResolvedValue(null);
      await expect(service.deleteDocument(userId, 'nope')).rejects.toThrow(
        ResourceNotFoundException,
      );

      mockDocumentRepo.findById.mockResolvedValue({ ...mockDocument, handymanProfileId: 'other' });
      await expect(service.deleteDocument(userId, 'doc-1')).rejects.toThrow(
        ResourceNotFoundException,
      );

      expect(mockDocumentRepo.deleteByIdAndProfileId).not.toHaveBeenCalled();
      expect(mockStorage.delete).not.toHaveBeenCalled();
    });

    it('404s and keeps the object when the row was already deleted concurrently', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(profileComplete);
      mockDocumentRepo.findById.mockResolvedValue(mockDocument);
      mockDocumentRepo.deleteByIdAndProfileId.mockResolvedValue(false);

      await expect(service.deleteDocument(userId, 'doc-1')).rejects.toThrow(
        ResourceNotFoundException,
      );
      expect(mockStorage.delete).not.toHaveBeenCalled();
    });

    it('403s and deletes nothing when the profile was submitted before the delete got the lock', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(profileComplete);
      mockProfileRepo.findById.mockResolvedValue({
        ...mockProfile,
        verificationStatus: VerificationStatus.DOCUMENTS_SUBMITTED,
      });
      mockDocumentRepo.findById.mockResolvedValue(mockDocument);

      await expect(service.deleteDocument(userId, 'doc-1')).rejects.toThrow(ForbiddenException);
      expect(mockDocumentRepo.deleteByIdAndProfileId).not.toHaveBeenCalled();
      expect(mockStorage.delete).not.toHaveBeenCalled();
    });

    it('should throw when profile not found', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(null);

      await expect(service.deleteDocument(userId, 'doc-1')).rejects.toThrow(
        HandymanProfileNotFoundException,
      );
    });

    it.each([VerificationStatus.DOCUMENTS_SUBMITTED, VerificationStatus.VERIFIED])(
      'refuses to delete while %s',
      async (verificationStatus) => {
        mockProfileRepo.findByUserId.mockResolvedValue({ ...mockProfile, verificationStatus });

        await expect(service.deleteDocument(userId, 'doc-1')).rejects.toThrow(ForbiddenException);
        expect(mockDocumentRepo.deleteByIdAndProfileId).not.toHaveBeenCalled();
      },
    );
  });

  describe('submitDocuments', () => {
    const profileComplete = {
      ...mockProfile,
      verificationStatus: VerificationStatus.PROFILE_COMPLETE,
    };
    const idDoc = { ...mockDocument, id: 'd1', type: 'GOVERNMENT_ID', status: 'PENDING' };
    const selfie = { ...mockDocument, id: 'd2', type: 'SELFIE', status: 'PENDING' };

    beforeEach(() => {
      // Status as re-read under the per-profile lock.
      mockProfileRepo.findById.mockResolvedValue(profileComplete);
    });

    it('should transition to DOCUMENTS_SUBMITTED when the required documents are present', async () => {
      const submittedProfile = {
        ...mockProfile,
        verificationStatus: VerificationStatus.DOCUMENTS_SUBMITTED,
      };
      mockProfileRepo.findByUserId.mockResolvedValue(profileComplete);
      mockProfileRepo.findById
        .mockResolvedValueOnce(profileComplete) // under the lock
        .mockResolvedValueOnce(submittedProfile); // reload
      mockDocumentRepo.findByProfileId.mockResolvedValue([idDoc, selfie]);
      mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue({ email: 'test@example.com' });

      const result = await service.submitDocuments(userId);

      expect(result).toEqual(submittedProfile);
      // The returned row is read inside the lock, after the transition.
      expect(mockProfileRepo.findById).toHaveBeenLastCalledWith(profileId, mockTx);
      expect(mockProfileRepo.transitionVerificationStatus).toHaveBeenCalledWith(
        profileId,
        [VerificationStatus.PROFILE_COMPLETE, VerificationStatus.REJECTED],
        VerificationStatus.DOCUMENTS_SUBMITTED,
        undefined,
        undefined,
        undefined,
        mockTx,
      );
      expect(mockPrisma.withProfileLock).toHaveBeenCalledWith(profileId, expect.any(Function));
      expect(mockDocumentRepo.findByProfileId).toHaveBeenCalledWith(profileId, mockTx);
      expect(mockEventEmitter.emit).toHaveBeenCalledWith(
        EVENTS.HANDYMAN_DOCUMENTS_SUBMITTED,
        expect.objectContaining({ userId }),
      );
    });

    it('should throw on invalid status transition', async () => {
      const verified = { ...mockProfile, verificationStatus: VerificationStatus.VERIFIED };
      mockProfileRepo.findByUserId.mockResolvedValue(verified);
      mockProfileRepo.findById.mockResolvedValue(verified);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue({ email: 'test@example.com' });

      await expect(service.submitDocuments(userId)).rejects.toThrow(
        InvalidVerificationTransitionException,
      );
    });

    it.each([
      ['no documents', []],
      ['only an ID', [idDoc]],
      ['only a selfie', [selfie]],
      ['only proof of address', [{ ...idDoc, type: 'PROOF_OF_ADDRESS' }]],
      ['a rejected selfie that was not replaced', [idDoc, { ...selfie, status: 'REJECTED' }]],
    ])('refuses to submit with %s', async (_label, documents) => {
      mockProfileRepo.findByUserId.mockResolvedValue(profileComplete);
      mockDocumentRepo.findByProfileId.mockResolvedValue(documents);

      await expect(service.submitDocuments(userId)).rejects.toThrow(BadRequestException);
      expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
    });

    it('refuses when the status changed between the unlocked read and the lock', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(profileComplete);
      mockProfileRepo.findById.mockResolvedValue({
        ...mockProfile,
        verificationStatus: VerificationStatus.DOCUMENTS_SUBMITTED,
      });
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue({ email: 'test@example.com' });

      await expect(service.submitDocuments(userId)).rejects.toThrow(
        InvalidVerificationTransitionException,
      );
      expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
      expect(mockEventEmitter.emit).not.toHaveBeenCalled();
    });

    it('validates the documents as they are under the lock (a racing delete cannot slip through)', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(profileComplete);
      // Under the lock the ID has already been deleted by the concurrent request.
      mockDocumentRepo.findByProfileId.mockResolvedValue([selfie]);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue({ email: 'test@example.com' });

      await expect(service.submitDocuments(userId)).rejects.toThrow(BadRequestException);
      expect(mockDocumentRepo.findByProfileId).toHaveBeenCalledWith(profileId, mockTx);
      expect(mockProfileRepo.transitionVerificationStatus).not.toHaveBeenCalled();
    });

    it('lets a REJECTED handyman resubmit once the rejected document is replaced', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue({
        ...mockProfile,
        verificationStatus: VerificationStatus.REJECTED,
      });
      mockProfileRepo.findById.mockResolvedValue({
        ...mockProfile,
        verificationStatus: VerificationStatus.REJECTED,
      });
      mockDocumentRepo.findByProfileId.mockResolvedValue([
        idDoc,
        { ...selfie, id: 'old', status: 'REJECTED' },
        { ...selfie, id: 'new', status: 'PENDING' },
      ]);
      mockProfileRepo.transitionVerificationStatus.mockResolvedValue(true);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue({ email: 'test@example.com' });

      await expect(service.submitDocuments(userId)).resolves.toBeDefined();
    });

    it('does not emit twice when a concurrent submit already moved the profile', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(profileComplete);
      mockDocumentRepo.findByProfileId.mockResolvedValue([idDoc, selfie]);
      mockProfileRepo.transitionVerificationStatus.mockResolvedValue(false);
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue({ email: 'test@example.com' });

      await expect(service.submitDocuments(userId)).rejects.toThrow(
        InvalidVerificationTransitionException,
      );
      expect(mockEventEmitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('browseOpenRequests', () => {
    it("never selects the customer's email or phone", async () => {
      const verifiedProfile = { ...mockProfile, verificationStatus: VerificationStatus.VERIFIED };
      mockProfileRepo.findByUserId.mockResolvedValue(verifiedProfile);
      mockPrisma.serviceRequest.findMany.mockResolvedValue([]);
      mockPrisma.serviceRequest.count.mockResolvedValue(0);

      await service.browseOpenRequests(userId, new PaginationDto());

      const call = mockPrisma.serviceRequest.findMany.mock.calls[0][0];
      // Regression for bug #2: this feed is visible to every verified
      // handyman before any application exists. It previously selected
      // email and phone, leaking every open request's customer contact
      // details to the whole handyman pool.
      expect(call.include.customer.select).toEqual({ id: true, username: true, avatar: true });
      expect(call.include.customer.select).not.toHaveProperty('email');
      expect(call.include.customer.select).not.toHaveProperty('phone');
    });
  });

  describe('applyToRequest', () => {
    const dto = { coverMessage: 'I can help', proposedRate: 5000 };

    it('should create application when valid', async () => {
      const verifiedProfile = {
        ...mockProfile,
        verificationStatus: VerificationStatus.VERIFIED,
      };
      const openRequest = {
        ...mockServiceRequest,
        status: ServiceRequestStatus.OPEN,
      };
      const mockApplication = {
        id: 'app-1',
        serviceRequestId: 'req-1',
        handymanProfileId: profileId,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(verifiedProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(openRequest);
      mockApplicationRepo.findExisting.mockResolvedValue(null);
      mockPrisma.serviceRequest.findUnique.mockResolvedValue(openRequest);
      mockPrisma.serviceRequestApplication.create.mockResolvedValue(mockApplication);

      const result = await service.applyToRequest(userId, 'req-1', dto);

      expect(result).toEqual(mockApplication);
    });

    // Bug #9's cancel fix added an application-cleanup step on cancel. The
    // insert here now re-checks status inside a transaction immediately
    // before writing, instead of trusting the read made several checks
    // earlier — closing most of the window where a cancel lands in between
    // and leaves a PENDING application on a CANCELLED request with no way
    // to ever remove it (no withdraw endpoint, and rejectApplication
    // requires the request to still be OPEN).
    it('rejects the race where the request was cancelled between the pre-checks and the write', async () => {
      const verifiedProfile = { ...mockProfile, verificationStatus: VerificationStatus.VERIFIED };
      const openRequest = { ...mockServiceRequest, status: ServiceRequestStatus.OPEN };

      mockProfileRepo.findByUserId.mockResolvedValue(verifiedProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(openRequest);
      mockApplicationRepo.findExisting.mockResolvedValue(null);
      mockPrisma.serviceRequest.findUnique.mockResolvedValue({
        ...openRequest,
        status: ServiceRequestStatus.CANCELLED,
      });

      await expect(service.applyToRequest(userId, 'req-1', dto)).rejects.toThrow(
        ServiceRequestNotOpenException,
      );
      expect(mockPrisma.serviceRequestApplication.create).not.toHaveBeenCalled();
    });

    it('should throw HandymanNotVerifiedException when not verified', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile); // UNVERIFIED

      await expect(service.applyToRequest(userId, 'req-1', dto)).rejects.toThrow(
        HandymanNotVerifiedException,
      );
    });

    it('should throw DuplicateApplicationException on duplicate', async () => {
      const verifiedProfile = {
        ...mockProfile,
        verificationStatus: VerificationStatus.VERIFIED,
      };
      const openRequest = {
        ...mockServiceRequest,
        status: ServiceRequestStatus.OPEN,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(verifiedProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(openRequest);
      mockApplicationRepo.findExisting.mockResolvedValue({
        id: 'existing-app',
        status: ApplicationStatus.PENDING,
      });

      await expect(service.applyToRequest(userId, 'req-1', dto)).rejects.toThrow(
        DuplicateApplicationException,
      );
    });

    // Bug #11: withdrawing (or being auto-rejected because the request went
    // to someone else, or reopened via cancelAssignedRequest) must not be a
    // one-way trapdoor — the unique (serviceRequestId, handymanProfileId)
    // constraint means a fresh `create` would 409 forever otherwise.
    it.each([ApplicationStatus.WITHDRAWN, ApplicationStatus.REJECTED])(
      'resurrects a %s application back to PENDING instead of rejecting as a duplicate',
      async (status) => {
        const verifiedProfile = { ...mockProfile, verificationStatus: VerificationStatus.VERIFIED };
        const openRequest = { ...mockServiceRequest, status: ServiceRequestStatus.OPEN };
        const existingApplication = {
          id: 'existing-app',
          serviceRequestId: 'req-1',
          handymanProfileId: profileId,
          status,
        };
        const resurrected = { ...existingApplication, status: ApplicationStatus.PENDING };

        mockProfileRepo.findByUserId.mockResolvedValue(verifiedProfile);
        mockServiceRequestRepo.findById.mockResolvedValue(openRequest);
        mockApplicationRepo.findExisting.mockResolvedValue(existingApplication);
        mockPrisma.serviceRequest.findUnique.mockResolvedValue(openRequest);
        mockPrisma.serviceRequestApplication.updateMany.mockResolvedValue({ count: 1 });
        mockPrisma.serviceRequestApplication.findUniqueOrThrow.mockResolvedValue(resurrected);

        const result = await service.applyToRequest(userId, 'req-1', dto);

        expect(result).toEqual(resurrected);
        expect(mockPrisma.serviceRequestApplication.updateMany).toHaveBeenCalledWith({
          where: {
            id: 'existing-app',
            status: { in: [ApplicationStatus.WITHDRAWN, ApplicationStatus.REJECTED] },
          },
          data: {
            status: ApplicationStatus.PENDING,
            coverMessage: dto.coverMessage,
            proposedRate: dto.proposedRate,
          },
        });
        expect(mockPrisma.serviceRequestApplication.create).not.toHaveBeenCalled();
      },
    );

    it('clears the prior cover message/rate on resurrect when the re-application omits them', async () => {
      const verifiedProfile = { ...mockProfile, verificationStatus: VerificationStatus.VERIFIED };
      const openRequest = { ...mockServiceRequest, status: ServiceRequestStatus.OPEN };
      const existingApplication = {
        id: 'existing-app',
        serviceRequestId: 'req-1',
        handymanProfileId: profileId,
        status: ApplicationStatus.WITHDRAWN,
        coverMessage: 'stale message',
        proposedRate: 9999,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(verifiedProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(openRequest);
      mockApplicationRepo.findExisting.mockResolvedValue(existingApplication);
      mockPrisma.serviceRequest.findUnique.mockResolvedValue(openRequest);
      mockPrisma.serviceRequestApplication.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.serviceRequestApplication.findUniqueOrThrow.mockResolvedValue({
        ...existingApplication,
        status: ApplicationStatus.PENDING,
        coverMessage: null,
        proposedRate: null,
      });

      await service.applyToRequest(userId, 'req-1', {});

      expect(mockPrisma.serviceRequestApplication.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'existing-app',
          status: { in: [ApplicationStatus.WITHDRAWN, ApplicationStatus.REJECTED] },
        },
        data: {
          status: ApplicationStatus.PENDING,
          coverMessage: null,
          proposedRate: null,
        },
      });
    });

    it('throws DuplicateApplicationException when the resurrect race is lost', async () => {
      const verifiedProfile = { ...mockProfile, verificationStatus: VerificationStatus.VERIFIED };
      const openRequest = { ...mockServiceRequest, status: ServiceRequestStatus.OPEN };
      const existingApplication = {
        id: 'existing-app',
        serviceRequestId: 'req-1',
        handymanProfileId: profileId,
        status: ApplicationStatus.WITHDRAWN,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(verifiedProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(openRequest);
      mockApplicationRepo.findExisting.mockResolvedValue(existingApplication);
      mockPrisma.serviceRequest.findUnique.mockResolvedValue(openRequest);
      mockPrisma.serviceRequestApplication.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.applyToRequest(userId, 'req-1', dto)).rejects.toThrow(
        DuplicateApplicationException,
      );
    });

    it('should throw ServiceRequestNotOpenException when request not OPEN', async () => {
      const verifiedProfile = {
        ...mockProfile,
        verificationStatus: VerificationStatus.VERIFIED,
      };
      const assignedRequest = {
        ...mockServiceRequest,
        status: ServiceRequestStatus.ASSIGNED,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(verifiedProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(assignedRequest);

      await expect(service.applyToRequest(userId, 'req-1', dto)).rejects.toThrow(
        ServiceRequestNotOpenException,
      );
    });

    // Bug #8: nothing stopped a handyman applying outside their own
    // categories — a plumber could apply for electrical work.
    it("should throw CategoryNotServicedException when the request's category isn't one of the handyman's", async () => {
      const verifiedProfile = { ...mockProfile, verificationStatus: VerificationStatus.VERIFIED };
      const openRequest = {
        ...mockServiceRequest,
        status: ServiceRequestStatus.OPEN,
        categoryId: 'electrical',
      };

      mockProfileRepo.findByUserId.mockResolvedValue(verifiedProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(openRequest);
      mockPrisma.handymanProfileCategory.findUnique.mockResolvedValue(null);

      await expect(service.applyToRequest(userId, 'req-1', dto)).rejects.toThrow(
        CategoryNotServicedException,
      );
      expect(mockPrisma.handymanProfileCategory.findUnique).toHaveBeenCalledWith({
        where: {
          handymanProfileId_categoryId: { handymanProfileId: profileId, categoryId: 'electrical' },
        },
      });
      expect(mockPrisma.serviceRequestApplication.create).not.toHaveBeenCalled();
    });

    it("allows the application when the category is one of the handyman's own", async () => {
      const verifiedProfile = { ...mockProfile, verificationStatus: VerificationStatus.VERIFIED };
      const openRequest = {
        ...mockServiceRequest,
        status: ServiceRequestStatus.OPEN,
        categoryId: 'plumbing',
      };
      const mockApplication = {
        id: 'app-1',
        serviceRequestId: 'req-1',
        handymanProfileId: profileId,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(verifiedProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(openRequest);
      mockPrisma.handymanProfileCategory.findUnique.mockResolvedValue({
        handymanProfileId: profileId,
        categoryId: 'plumbing',
      });
      mockApplicationRepo.findExisting.mockResolvedValue(null);
      mockPrisma.serviceRequest.findUnique.mockResolvedValue(openRequest);
      mockPrisma.serviceRequestApplication.create.mockResolvedValue(mockApplication);

      const result = await service.applyToRequest(userId, 'req-1', dto);

      expect(result).toEqual(mockApplication);
    });
  });

  describe('withdrawApplication', () => {
    const appId = 'app-1';

    it('should withdraw a pending application', async () => {
      const pendingApplication = {
        id: appId,
        handymanProfileId: profileId,
        status: ApplicationStatus.PENDING,
      };
      const withdrawnApplication = {
        ...pendingApplication,
        status: ApplicationStatus.WITHDRAWN,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockApplicationRepo.findById.mockResolvedValue(pendingApplication);
      mockPrisma.serviceRequestApplication.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.serviceRequestApplication.findUniqueOrThrow.mockResolvedValue(
        withdrawnApplication,
      );

      const result = await service.withdrawApplication(userId, appId);

      expect(result).toEqual(withdrawnApplication);
      expect(mockPrisma.serviceRequestApplication.updateMany).toHaveBeenCalledWith({
        where: { id: appId, status: ApplicationStatus.PENDING },
        data: { status: ApplicationStatus.WITHDRAWN },
      });
    });

    it('should throw when the application belongs to another handyman', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockApplicationRepo.findById.mockResolvedValue({
        id: appId,
        handymanProfileId: 'other-profile',
        status: ApplicationStatus.PENDING,
      });

      await expect(service.withdrawApplication(userId, appId)).rejects.toThrow(
        ResourceNotFoundException,
      );
    });

    it('should throw when the application is no longer pending', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockApplicationRepo.findById.mockResolvedValue({
        id: appId,
        handymanProfileId: profileId,
        status: ApplicationStatus.ACCEPTED,
      });
      mockPrisma.serviceRequestApplication.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.withdrawApplication(userId, appId)).rejects.toThrow(
        ApplicationNotWithdrawableException,
      );
    });

    it('should throw when the application does not exist', async () => {
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockApplicationRepo.findById.mockResolvedValue(null);

      await expect(service.withdrawApplication(userId, 'nonexistent')).rejects.toThrow(
        ResourceNotFoundException,
      );
    });
  });

  describe('cancelAssignedRequest', () => {
    it('should return the request to OPEN and withdraw the accepted application', async () => {
      const assignedRequest = {
        ...mockServiceRequest,
        status: ServiceRequestStatus.ASSIGNED,
        assignedHandymanId: profileId,
        customerId: 'customer-1',
      };
      const openRequest = {
        ...assignedRequest,
        status: ServiceRequestStatus.OPEN,
        assignedHandymanId: null,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(assignedRequest);
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.serviceRequestApplication.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.serviceRequest.findUniqueOrThrow.mockResolvedValue(openRequest);

      const result = await service.cancelAssignedRequest(userId, 'req-1');

      expect(result).toEqual(openRequest);
      expect(mockPrisma.serviceRequest.updateMany).toHaveBeenCalledWith({
        where: { id: 'req-1', status: ServiceRequestStatus.ASSIGNED },
        data: { status: ServiceRequestStatus.OPEN, assignedHandymanId: null },
      });
      expect(mockPrisma.serviceRequestApplication.updateMany).toHaveBeenCalledWith({
        where: {
          serviceRequestId: 'req-1',
          handymanProfileId: profileId,
          status: ApplicationStatus.ACCEPTED,
        },
        data: { status: ApplicationStatus.WITHDRAWN },
      });
      expect(mockEventEmitter.emit).toHaveBeenCalledWith(
        EVENTS.SERVICE_REQUEST_UNASSIGNED,
        expect.objectContaining({
          serviceRequestId: 'req-1',
          customerId: 'customer-1',
          handymanProfileId: profileId,
        }),
      );
    });

    it('should throw when not assigned to this handyman', async () => {
      const request = {
        ...mockServiceRequest,
        assignedHandymanId: 'other-profile',
        status: ServiceRequestStatus.ASSIGNED,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(request);

      await expect(service.cancelAssignedRequest(userId, 'req-1')).rejects.toThrow(
        ResourceNotFoundException,
      );
    });

    it('should throw when the request is no longer ASSIGNED', async () => {
      const request = {
        ...mockServiceRequest,
        status: ServiceRequestStatus.IN_PROGRESS,
        assignedHandymanId: profileId,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(request);

      await expect(service.cancelAssignedRequest(userId, 'req-1')).rejects.toThrow(
        InvalidVerificationTransitionException,
      );
    });

    it('should throw when a concurrent change already moved the request out of ASSIGNED', async () => {
      const assignedRequest = {
        ...mockServiceRequest,
        status: ServiceRequestStatus.ASSIGNED,
        assignedHandymanId: profileId,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(assignedRequest);
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.cancelAssignedRequest(userId, 'req-1')).rejects.toThrow(
        ServiceRequestStatusChangedException,
      );
      expect(mockEventEmitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('startRequest', () => {
    it('should transition to IN_PROGRESS when assigned to handyman', async () => {
      const assignedRequest = {
        ...mockServiceRequest,
        status: ServiceRequestStatus.ASSIGNED,
        assignedHandymanId: profileId,
      };
      const inProgressRequest = {
        ...assignedRequest,
        status: ServiceRequestStatus.IN_PROGRESS,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(assignedRequest);
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.serviceRequest.findUniqueOrThrow.mockResolvedValue(inProgressRequest);

      const result = await service.startRequest(userId, 'req-1');

      expect(result).toEqual(inProgressRequest);
      expect(mockPrisma.serviceRequest.updateMany).toHaveBeenCalledWith({
        where: { id: 'req-1', status: ServiceRequestStatus.ASSIGNED },
        data: { status: ServiceRequestStatus.IN_PROGRESS },
      });
    });

    // Bug #9's cancel fix made ASSIGNED a state a customer can cancel out
    // from under a handyman. Without this guard, a cancel landing between
    // the pre-check read and the write here would resurrect a request the
    // system had already told everyone was cancelled.
    it('rejects the race where the request was cancelled between the read and the write', async () => {
      const assignedRequest = {
        ...mockServiceRequest,
        status: ServiceRequestStatus.ASSIGNED,
        assignedHandymanId: profileId,
      };
      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(assignedRequest);
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.startRequest(userId, 'req-1')).rejects.toThrow(
        InvalidVerificationTransitionException,
      );
    });

    it('should throw when not assigned to this handyman', async () => {
      const request = {
        ...mockServiceRequest,
        assignedHandymanId: 'other-profile',
        status: ServiceRequestStatus.ASSIGNED,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(request);

      await expect(service.startRequest(userId, 'req-1')).rejects.toThrow(
        ResourceNotFoundException,
      );
    });

    it('should throw on invalid status transition', async () => {
      const completedRequest = {
        ...mockServiceRequest,
        status: ServiceRequestStatus.COMPLETED,
        assignedHandymanId: profileId,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(completedRequest);

      await expect(service.startRequest(userId, 'req-1')).rejects.toThrow(
        InvalidVerificationTransitionException,
      );
    });
  });

  describe('completeRequest', () => {
    it('should transition to AWAITING_CONFIRMATION and emit event', async () => {
      const inProgressRequest = {
        ...mockServiceRequest,
        status: ServiceRequestStatus.IN_PROGRESS,
        assignedHandymanId: profileId,
        customerId: 'customer-1',
      };
      const awaitingConfirmationRequest = {
        ...inProgressRequest,
        status: ServiceRequestStatus.AWAITING_CONFIRMATION,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(inProgressRequest);
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.serviceRequest.findUniqueOrThrow.mockResolvedValue(awaitingConfirmationRequest);

      const result = await service.completeRequest(userId, 'req-1');

      expect(result).toEqual(awaitingConfirmationRequest);
      expect(mockPrisma.serviceRequest.updateMany).toHaveBeenCalledWith({
        where: { id: 'req-1', status: ServiceRequestStatus.IN_PROGRESS },
        data: { status: ServiceRequestStatus.AWAITING_CONFIRMATION },
      });
      expect(mockEventEmitter.emit).toHaveBeenCalledWith(
        EVENTS.SERVICE_REQUEST_COMPLETION_SUBMITTED,
        expect.objectContaining({
          serviceRequestId: 'req-1',
          handymanProfileId: profileId,
          customerId: 'customer-1',
        }),
      );
    });

    it('should throw when not assigned to this handyman', async () => {
      const request = {
        ...mockServiceRequest,
        assignedHandymanId: 'other-profile',
        status: ServiceRequestStatus.IN_PROGRESS,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(request);

      await expect(service.completeRequest(userId, 'req-1')).rejects.toThrow(
        ResourceNotFoundException,
      );
    });

    it('should throw on invalid status transition', async () => {
      const assignedRequest = {
        ...mockServiceRequest,
        status: ServiceRequestStatus.ASSIGNED,
        assignedHandymanId: profileId,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(assignedRequest);

      await expect(service.completeRequest(userId, 'req-1')).rejects.toThrow(
        InvalidVerificationTransitionException,
      );
    });

    it('should throw when a concurrent completion already changed the status', async () => {
      const inProgressRequest = {
        ...mockServiceRequest,
        status: ServiceRequestStatus.IN_PROGRESS,
        assignedHandymanId: profileId,
      };

      mockProfileRepo.findByUserId.mockResolvedValue(mockProfile);
      mockServiceRequestRepo.findById.mockResolvedValue(inProgressRequest);
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.completeRequest(userId, 'req-1')).rejects.toThrow(
        InvalidVerificationTransitionException,
      );
      expect(mockEventEmitter.emit).not.toHaveBeenCalled();
    });
  });
});
