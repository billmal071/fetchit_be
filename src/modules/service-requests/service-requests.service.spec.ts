import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ApplicationStatus, ServiceRequestStatus } from '@prisma/client';
import { ServiceRequestsService } from './service-requests.service';
import {
  SERVICE_REQUEST_REPOSITORY,
  SERVICE_REQUEST_APPLICATION_REPOSITORY,
} from '@/database/repositories';
import { PrismaService } from '@/database/prisma.service';
import { EVENTS } from '@common/constants';
import {
  ResourceNotFoundException,
  ServiceRequestNotOpenException,
  ApplicationNotPendingException,
  ServiceRequestStatusChangedException,
} from '@common/exceptions/domain.exception';
import { ServiceRequestQueryDto } from './dto';
import { ForbiddenException } from '@common/exceptions/base.exception';

describe('ServiceRequestsService', () => {
  let service: ServiceRequestsService;
  let mockRequestRepo: Record<string, jest.Mock>;
  let mockApplicationRepo: Record<string, jest.Mock>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let mockPrisma: any;
  let mockEventEmitter: { emit: jest.Mock };

  const userId = 'user-1';
  const otherUserId = 'user-2';
  const requestId = 'req-1';
  const appId = 'app-1';

  const mockRequest = {
    id: requestId,
    customerId: userId,
    categoryId: 'cat-1',
    title: 'Fix my sink',
    description: 'Kitchen sink is leaking',
    location: 'Lagos',
    latitude: 6.5,
    longitude: 3.4,
    budgetMin: 5000,
    budgetMax: 10000,
    status: ServiceRequestStatus.OPEN,
    assignedHandymanId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockApplication = {
    id: appId,
    serviceRequestId: requestId,
    handymanProfileId: 'profile-1',
    coverMessage: 'I can help',
    proposedRate: 7000,
    status: ApplicationStatus.PENDING,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(async () => {
    mockRequestRepo = {
      findById: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      findByCustomerId: jest.fn(),
    };

    mockApplicationRepo = {
      findById: jest.fn(),
      findByRequestId: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    };

    mockPrisma = {
      serviceRequest: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        findUniqueOrThrow: jest.fn(),
      },
      serviceRequestApplication: {
        findMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn(),
      },
      $transaction: jest.fn(),
    };

    mockEventEmitter = { emit: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ServiceRequestsService,
        { provide: SERVICE_REQUEST_REPOSITORY, useValue: mockRequestRepo },
        { provide: SERVICE_REQUEST_APPLICATION_REPOSITORY, useValue: mockApplicationRepo },
        { provide: PrismaService, useValue: mockPrisma },
        { provide: EventEmitter2, useValue: mockEventEmitter },
      ],
    }).compile();

    service = module.get<ServiceRequestsService>(ServiceRequestsService);
  });

  describe('create', () => {
    it('should create service request and emit event', async () => {
      const dto = {
        categoryId: 'cat-1',
        title: 'Fix my sink',
        description: 'Kitchen sink is leaking',
        location: 'Lagos',
        latitude: 6.5,
        longitude: 3.4,
        budgetMin: 5000,
        budgetMax: 10000,
      };
      mockRequestRepo.create.mockResolvedValue(mockRequest);

      const result = await service.create(userId, dto);

      expect(result).toEqual(mockRequest);
      expect(mockRequestRepo.create).toHaveBeenCalledWith({
        customer: { connect: { id: userId } },
        category: { connect: { id: dto.categoryId } },
        title: dto.title,
        description: dto.description,
        location: dto.location,
        latitude: dto.latitude,
        longitude: dto.longitude,
        budgetMin: dto.budgetMin,
        budgetMax: dto.budgetMax,
      });
      expect(mockEventEmitter.emit).toHaveBeenCalledWith(
        EVENTS.SERVICE_REQUEST_CREATED,
        expect.objectContaining({
          serviceRequestId: requestId,
          customerId: userId,
        }),
      );
    });
  });

  describe('findAll sorting', () => {
    const run = async (sortBy?: string): Promise<unknown> => {
      mockPrisma.serviceRequest.findMany.mockResolvedValue([]);
      mockPrisma.serviceRequest.count.mockResolvedValue(0);
      await service.findAll('user-1', Object.assign(new ServiceRequestQueryDto(), { sortBy }));
      return mockPrisma.serviceRequest.findMany.mock.calls[0][0].orderBy;
    };

    it('falls back to createdAt for an unknown sortBy instead of a Prisma 500', async () => {
      expect(await run('foo')).toEqual([{ createdAt: 'desc' }, { id: 'asc' }]);
    });

    it('honours an allowed sortBy', async () => {
      expect(await run('title')).toEqual([{ title: 'desc' }, { id: 'asc' }]);
    });

    it('defaults to createdAt desc without sortBy', async () => {
      expect(await run(undefined)).toEqual([{ createdAt: 'desc' }, { id: 'asc' }]);
    });
  });

  describe('findOne', () => {
    it('should return request for the customer who owns it', async () => {
      const requestWithIncludes = {
        ...mockRequest,
        customer: { id: userId },
        assignedHandyman: null,
        applications: [],
      };
      mockPrisma.serviceRequest.findUnique.mockResolvedValue(requestWithIncludes);

      const result = await service.findOne(requestId, userId, 'USER');

      expect(result).toEqual(requestWithIncludes);
    });

    // Bug #7: every applicant's email/phone was embedded here, visible to the
    // customer before they chose anyone.
    it("never selects an applicant's email or phone", async () => {
      mockPrisma.serviceRequest.findUnique.mockResolvedValue({
        ...mockRequest,
        customer: { id: userId },
        assignedHandyman: null,
        applications: [],
      });

      await service.findOne(requestId, userId, 'USER');

      const call = mockPrisma.serviceRequest.findUnique.mock.calls[0][0];
      const profileSelect = call.include.applications.include.handymanProfile.select;
      // A bare `include` with no `select` returns every HandymanProfile
      // scalar — location/latitude/longitude and rejectionReason leak just
      // as badly as email/phone, so the fix must be a `select`, not merely a
      // narrower nested one.
      expect(call.include.applications.include.handymanProfile.include).toBeUndefined();
      expect(profileSelect).not.toHaveProperty('location');
      expect(profileSelect).not.toHaveProperty('latitude');
      expect(profileSelect).not.toHaveProperty('longitude');
      expect(profileSelect).not.toHaveProperty('rejectionReason');
      expect(profileSelect.user.select).toEqual({ id: true, username: true, avatar: true });
      expect(profileSelect.user.select).not.toHaveProperty('email');
      expect(profileSelect.user.select).not.toHaveProperty('phone');
    });

    it('should throw ResourceNotFoundException when not found', async () => {
      mockPrisma.serviceRequest.findUnique.mockResolvedValue(null);

      await expect(service.findOne('nonexistent', userId, 'USER')).rejects.toThrow(
        ResourceNotFoundException,
      );
    });

    it('should throw ForbiddenException for unauthorized user', async () => {
      const requestWithIncludes = {
        ...mockRequest,
        customer: { id: userId },
        assignedHandyman: null,
        applications: [],
      };
      mockPrisma.serviceRequest.findUnique.mockResolvedValue(requestWithIncludes);

      await expect(service.findOne(requestId, otherUserId, 'USER')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should allow admin to view any request', async () => {
      const requestWithIncludes = {
        ...mockRequest,
        customer: { id: userId },
        assignedHandyman: null,
        applications: [],
      };
      mockPrisma.serviceRequest.findUnique.mockResolvedValue(requestWithIncludes);

      const result = await service.findOne(requestId, otherUserId, 'ADMIN');

      expect(result).toEqual(requestWithIncludes);
    });
  });

  describe('update', () => {
    it('should update when request is OPEN and user is owner', async () => {
      const dto = { title: 'Updated title' };
      const updated = { ...mockRequest, title: 'Updated title' };
      mockRequestRepo.findById.mockResolvedValue(mockRequest);
      mockRequestRepo.update.mockResolvedValue(updated);

      const result = await service.update(requestId, userId, dto);

      expect(result).toEqual(updated);
      expect(mockRequestRepo.update).toHaveBeenCalledWith(requestId, dto);
    });

    it('should throw ResourceNotFoundException when not found', async () => {
      mockRequestRepo.findById.mockResolvedValue(null);

      await expect(service.update('nonexistent', userId, { title: 'test' })).rejects.toThrow(
        ResourceNotFoundException,
      );
    });

    it('should throw ForbiddenException when not the owner', async () => {
      mockRequestRepo.findById.mockResolvedValue(mockRequest);

      await expect(service.update(requestId, otherUserId, { title: 'test' })).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should throw ServiceRequestNotOpenException when not OPEN', async () => {
      const assignedRequest = { ...mockRequest, status: ServiceRequestStatus.ASSIGNED };
      mockRequestRepo.findById.mockResolvedValue(assignedRequest);

      await expect(service.update(requestId, userId, { title: 'test' })).rejects.toThrow(
        ServiceRequestNotOpenException,
      );
    });
  });

  describe('cancel', () => {
    const runTransaction = (): void => {
      mockPrisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(mockPrisma));
    };

    it('should cancel with timestamp when OPEN', async () => {
      const cancelled = {
        ...mockRequest,
        status: ServiceRequestStatus.CANCELLED,
        cancelledAt: new Date(),
      };
      mockRequestRepo.findById.mockResolvedValue(mockRequest);
      runTransaction();
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.serviceRequest.findUniqueOrThrow.mockResolvedValue(cancelled);

      const result = await service.cancel(requestId, userId);

      expect(result).toEqual(cancelled);
      expect(mockPrisma.serviceRequest.updateMany).toHaveBeenCalledWith({
        where: { id: requestId, status: ServiceRequestStatus.OPEN },
        data: { status: ServiceRequestStatus.CANCELLED, cancelledAt: expect.any(Date) },
      });
      // Proves the interactive-transaction form specifically: inlining these
      // statements directly on `this.prisma` (dropping atomicity) would
      // still pass every assertion above.
      expect(mockPrisma.$transaction).toHaveBeenCalledWith(expect.any(Function));
    });

    it('should cancel an ASSIGNED request', async () => {
      const assigned = { ...mockRequest, status: ServiceRequestStatus.ASSIGNED };
      const cancelled = {
        ...assigned,
        status: ServiceRequestStatus.CANCELLED,
        cancelledAt: new Date(),
      };
      mockRequestRepo.findById.mockResolvedValue(assigned);
      runTransaction();
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.serviceRequest.findUniqueOrThrow.mockResolvedValue(cancelled);

      const result = await service.cancel(requestId, userId);

      expect(result).toEqual(cancelled);
    });

    // Bug #9: an ACCEPTED (or still-PENDING) application used to stay exactly
    // that forever on a cancelled request — invisible to the handyman's own
    // "my applications" view as anything but still-active, and after bug #6's
    // fix, no longer even rejectable (rejectApplication now requires the
    // request to still be OPEN).
    it('rejects every PENDING/ACCEPTED application on the request', async () => {
      const assigned = { ...mockRequest, status: ServiceRequestStatus.ASSIGNED };
      mockRequestRepo.findById.mockResolvedValue(assigned);
      runTransaction();
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.serviceRequest.findUniqueOrThrow.mockResolvedValue({
        ...assigned,
        status: ServiceRequestStatus.CANCELLED,
      });

      await service.cancel(requestId, userId);

      expect(mockPrisma.serviceRequestApplication.updateMany).toHaveBeenCalledWith({
        where: {
          serviceRequestId: requestId,
          status: { in: [ApplicationStatus.PENDING, ApplicationStatus.ACCEPTED] },
        },
        data: { status: ApplicationStatus.REJECTED },
      });
    });

    // Bug #9: emits nothing today, so the assigned handyman is never told
    // their job vanished out from under them.
    it('emits SERVICE_REQUEST_CANCELLED with the assigned handyman, if any', async () => {
      const assigned = {
        ...mockRequest,
        status: ServiceRequestStatus.ASSIGNED,
        assignedHandymanId: 'profile-1',
      };
      mockRequestRepo.findById.mockResolvedValue(assigned);
      runTransaction();
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.serviceRequest.findUniqueOrThrow.mockResolvedValue({
        ...assigned,
        status: ServiceRequestStatus.CANCELLED,
      });

      await service.cancel(requestId, userId);

      expect(mockEventEmitter.emit).toHaveBeenCalledWith(
        EVENTS.SERVICE_REQUEST_CANCELLED,
        expect.objectContaining({
          serviceRequestId: requestId,
          customerId: userId,
          handymanProfileId: 'profile-1',
        }),
      );
    });

    // Bug #9: cancelling an IN_PROGRESS job used to be allowed — work has
    // actually started by then, which is a dispute/refund situation, not a
    // simple customer-initiated cancel.
    it('should throw ForbiddenException on IN_PROGRESS request', async () => {
      const inProgress = { ...mockRequest, status: ServiceRequestStatus.IN_PROGRESS };
      mockRequestRepo.findById.mockResolvedValue(inProgress);

      await expect(service.cancel(requestId, userId)).rejects.toThrow(ForbiddenException);
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('should throw ForbiddenException on COMPLETED request', async () => {
      const completed = { ...mockRequest, status: ServiceRequestStatus.COMPLETED };
      mockRequestRepo.findById.mockResolvedValue(completed);

      await expect(service.cancel(requestId, userId)).rejects.toThrow(ForbiddenException);
    });

    it('should throw ForbiddenException on CANCELLED request', async () => {
      const cancelled = { ...mockRequest, status: ServiceRequestStatus.CANCELLED };
      mockRequestRepo.findById.mockResolvedValue(cancelled);

      await expect(service.cancel(requestId, userId)).rejects.toThrow(ForbiddenException);
    });

    it('should throw ForbiddenException when not the owner', async () => {
      mockRequestRepo.findById.mockResolvedValue(mockRequest);

      await expect(service.cancel(requestId, otherUserId)).rejects.toThrow(ForbiddenException);
    });

    it('rejects the race where the request already left its expected status', async () => {
      mockRequestRepo.findById.mockResolvedValue(mockRequest);
      runTransaction();
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.cancel(requestId, userId)).rejects.toThrow(
        ServiceRequestStatusChangedException,
      );
      expect(mockPrisma.serviceRequestApplication.updateMany).not.toHaveBeenCalled();
    });

    it('rejects the same race starting from ASSIGNED, scoped to that status', async () => {
      const assigned = { ...mockRequest, status: ServiceRequestStatus.ASSIGNED };
      mockRequestRepo.findById.mockResolvedValue(assigned);
      runTransaction();
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.cancel(requestId, userId)).rejects.toThrow(
        ServiceRequestStatusChangedException,
      );
      expect(mockPrisma.serviceRequest.updateMany).toHaveBeenCalledWith({
        where: { id: requestId, status: ServiceRequestStatus.ASSIGNED },
        data: { status: ServiceRequestStatus.CANCELLED, cancelledAt: expect.any(Date) },
      });
    });
  });

  describe('getApplications', () => {
    it('should return the applications for the owning customer', async () => {
      mockRequestRepo.findById.mockResolvedValue(mockRequest);
      mockPrisma.serviceRequestApplication.findMany.mockResolvedValue([mockApplication]);

      const result = await service.getApplications(requestId, userId);

      expect(result).toEqual([mockApplication]);
    });

    it('should throw ForbiddenException when not the owner', async () => {
      mockRequestRepo.findById.mockResolvedValue(mockRequest);

      await expect(service.getApplications(requestId, otherUserId)).rejects.toThrow(
        ForbiddenException,
      );
    });

    // Bug #7: every applicant's email/phone — and, via a bare `include`,
    // every other HandymanProfile scalar (location/rejectionReason) — was
    // visible here, to the customer, before they chose anyone.
    it("never selects an applicant's contact details or sensitive profile fields", async () => {
      mockRequestRepo.findById.mockResolvedValue(mockRequest);
      mockPrisma.serviceRequestApplication.findMany.mockResolvedValue([]);

      await service.getApplications(requestId, userId);

      const call = mockPrisma.serviceRequestApplication.findMany.mock.calls[0][0];
      const profileSelect = call.include.handymanProfile.select;
      expect(call.include.handymanProfile.include).toBeUndefined();
      expect(profileSelect).not.toHaveProperty('location');
      expect(profileSelect).not.toHaveProperty('latitude');
      expect(profileSelect).not.toHaveProperty('longitude');
      expect(profileSelect).not.toHaveProperty('rejectionReason');
      expect(profileSelect.user.select).toEqual({ id: true, username: true, avatar: true });
      expect(profileSelect.user.select).not.toHaveProperty('email');
      expect(profileSelect.user.select).not.toHaveProperty('phone');
    });
  });

  describe('acceptApplication', () => {
    // $transaction now takes a callback (interactive transaction), not an
    // array — simulate Prisma by invoking the callback with a `tx` that
    // shares the same jest mocks, so assertions on mockPrisma.serviceRequest.*
    // still see the calls made through `tx`.
    const runTransaction = (): void => {
      mockPrisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(mockPrisma));
    };

    it('accepts the application, assigns the handyman, rejects other apps, and emits the event', async () => {
      const updatedRequest = {
        ...mockRequest,
        status: ServiceRequestStatus.ASSIGNED,
        assignedHandymanId: 'profile-1',
      };

      mockRequestRepo.findById.mockResolvedValue(mockRequest);
      mockApplicationRepo.findById.mockResolvedValue(mockApplication);
      runTransaction();
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.serviceRequest.findUniqueOrThrow.mockResolvedValue(updatedRequest);

      const result = await service.acceptApplication(requestId, appId, userId);

      expect(result).toEqual(updatedRequest);
      // The guard: a conditional update scoped to the still-OPEN row, not an
      // unconditional one — this is what makes a concurrent second accept
      // see count: 0 instead of silently succeeding.
      expect(mockPrisma.serviceRequest.updateMany).toHaveBeenCalledWith({
        where: { id: requestId, status: ServiceRequestStatus.OPEN },
        data: { status: ServiceRequestStatus.ASSIGNED, assignedHandymanId: 'profile-1' },
      });
      expect(mockPrisma.serviceRequestApplication.updateMany).toHaveBeenCalledWith({
        where: { id: appId, status: ApplicationStatus.PENDING },
        data: { status: ApplicationStatus.ACCEPTED },
      });
      expect(mockPrisma.serviceRequestApplication.updateMany).toHaveBeenCalledWith({
        where: {
          serviceRequestId: requestId,
          status: ApplicationStatus.PENDING,
          id: { not: appId },
        },
        data: { status: ApplicationStatus.REJECTED },
      });
      expect(mockEventEmitter.emit).toHaveBeenCalledWith(
        EVENTS.SERVICE_REQUEST_ASSIGNED,
        expect.objectContaining({
          serviceRequestId: requestId,
          handymanProfileId: 'profile-1',
        }),
      );
      // Proves the interactive-transaction form specifically: an array
      // argument (the old, non-atomic form) is not a function, so inlining
      // the four statements directly on `this.prisma` instead of `tx` would
      // fail this assertion even though the three accept/reject tests above
      // would still pass on their own.
      expect(mockPrisma.$transaction).toHaveBeenCalledWith(expect.any(Function));
    });

    it('rejects the whole transaction when a concurrent accept already won the race', async () => {
      // Regression for the fixed bug: both callers pass the pre-transaction
      // `request.status === OPEN` read, but only one can win the conditional
      // update. The loser must see 0 rows matched and throw, not proceed to
      // mark applications or emit the event.
      mockRequestRepo.findById.mockResolvedValue(mockRequest);
      mockApplicationRepo.findById.mockResolvedValue(mockApplication);
      runTransaction();
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.acceptApplication(requestId, appId, userId)).rejects.toThrow(
        ServiceRequestNotOpenException,
      );

      expect(mockPrisma.serviceRequestApplication.update).not.toHaveBeenCalled();
      expect(mockPrisma.serviceRequestApplication.updateMany).not.toHaveBeenCalled();
      expect(mockEventEmitter.emit).not.toHaveBeenCalled();
    });

    it('should throw ForbiddenException when not the owner', async () => {
      mockRequestRepo.findById.mockResolvedValue(mockRequest);

      await expect(service.acceptApplication(requestId, appId, otherUserId)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should throw ServiceRequestNotOpenException when not OPEN', async () => {
      const assigned = { ...mockRequest, status: ServiceRequestStatus.ASSIGNED };
      mockRequestRepo.findById.mockResolvedValue(assigned);

      await expect(service.acceptApplication(requestId, appId, userId)).rejects.toThrow(
        ServiceRequestNotOpenException,
      );
    });

    it('should throw ResourceNotFoundException when application not found', async () => {
      mockRequestRepo.findById.mockResolvedValue(mockRequest);
      mockApplicationRepo.findById.mockResolvedValue(null);

      await expect(service.acceptApplication(requestId, appId, userId)).rejects.toThrow(
        ResourceNotFoundException,
      );
    });

    // Bug #5: nothing checked the application's own status — a WITHDRAWN or
    // REJECTED application could still be accepted.
    it('should throw ApplicationNotPendingException when the application is WITHDRAWN', async () => {
      const withdrawn = { ...mockApplication, status: ApplicationStatus.WITHDRAWN };
      mockRequestRepo.findById.mockResolvedValue(mockRequest);
      mockApplicationRepo.findById.mockResolvedValue(withdrawn);

      await expect(service.acceptApplication(requestId, appId, userId)).rejects.toThrow(
        ApplicationNotPendingException,
      );
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('rejects the race where this exact application was rejected between the pre-check and the transaction', async () => {
      // The reachable version of this race, not a hypothetical: reject
      // application A (the request stays OPEN — rejectApplication doesn't
      // touch it), then accept A. Pre-fix, acceptApplication's unconditional
      // `update` happily flipped REJECTED -> ACCEPTED and assigned the
      // handyman anyway. The request-level guard alone can't catch this,
      // because the request is still OPEN the whole time — only the
      // application-level conditional update does.
      mockRequestRepo.findById.mockResolvedValue(mockRequest);
      mockApplicationRepo.findById.mockResolvedValue(mockApplication);
      runTransaction();
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.serviceRequestApplication.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.acceptApplication(requestId, appId, userId)).rejects.toThrow(
        ApplicationNotPendingException,
      );
      expect(mockEventEmitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('rejectApplication', () => {
    it('should reject the application', async () => {
      const rejected = { ...mockApplication, status: ApplicationStatus.REJECTED };
      mockRequestRepo.findById.mockResolvedValue(mockRequest);
      mockApplicationRepo.findById.mockResolvedValue(mockApplication);
      mockPrisma.serviceRequestApplication.findUniqueOrThrow.mockResolvedValue(rejected);

      const result = await service.rejectApplication(requestId, appId, userId);

      expect(result).toEqual(rejected);
      expect(mockPrisma.serviceRequestApplication.updateMany).toHaveBeenCalledWith({
        where: { id: appId, status: ApplicationStatus.PENDING },
        data: { status: ApplicationStatus.REJECTED },
      });
    });

    it('should throw ForbiddenException when not the owner', async () => {
      mockRequestRepo.findById.mockResolvedValue(mockRequest);

      await expect(service.rejectApplication(requestId, appId, otherUserId)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should throw ResourceNotFoundException when application not found', async () => {
      mockRequestRepo.findById.mockResolvedValue(mockRequest);
      mockApplicationRepo.findById.mockResolvedValue(null);

      await expect(service.rejectApplication(requestId, appId, userId)).rejects.toThrow(
        ResourceNotFoundException,
      );
    });

    // Bug #6: rejecting used to be unconditional — an already-ACCEPTED
    // application could be flipped to REJECTED, leaving the request
    // ASSIGNED to a handyman whose application now says REJECTED.
    it('should throw ApplicationNotPendingException when the application is already ACCEPTED', async () => {
      const accepted = { ...mockApplication, status: ApplicationStatus.ACCEPTED };
      mockRequestRepo.findById.mockResolvedValue(mockRequest);
      mockApplicationRepo.findById.mockResolvedValue(accepted);

      await expect(service.rejectApplication(requestId, appId, userId)).rejects.toThrow(
        ApplicationNotPendingException,
      );
      expect(mockPrisma.serviceRequestApplication.updateMany).not.toHaveBeenCalled();
    });

    it('should throw ServiceRequestNotOpenException when the request is no longer OPEN', async () => {
      const assigned = { ...mockRequest, status: ServiceRequestStatus.ASSIGNED };
      mockRequestRepo.findById.mockResolvedValue(assigned);
      mockApplicationRepo.findById.mockResolvedValue(mockApplication);

      await expect(service.rejectApplication(requestId, appId, userId)).rejects.toThrow(
        ServiceRequestNotOpenException,
      );
    });

    it('rejects the race where a concurrent accept already moved the application out of PENDING', async () => {
      mockRequestRepo.findById.mockResolvedValue(mockRequest);
      mockApplicationRepo.findById.mockResolvedValue(mockApplication);
      mockPrisma.serviceRequestApplication.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.rejectApplication(requestId, appId, userId)).rejects.toThrow(
        ApplicationNotPendingException,
      );
    });
  });

  describe('confirmCompletion', () => {
    it('should complete with timestamp and emit event', async () => {
      const awaitingConfirmation = {
        ...mockRequest,
        status: ServiceRequestStatus.AWAITING_CONFIRMATION,
        assignedHandymanId: 'profile-1',
      };
      const completed = {
        ...awaitingConfirmation,
        status: ServiceRequestStatus.COMPLETED,
        completedAt: expect.any(Date),
      };
      mockRequestRepo.findById.mockResolvedValue(awaitingConfirmation);
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.serviceRequest.findUniqueOrThrow.mockResolvedValue(completed);

      const result = await service.confirmCompletion(requestId, userId);

      expect(result).toEqual(completed);
      expect(mockPrisma.serviceRequest.updateMany).toHaveBeenCalledWith({
        where: { id: requestId, status: ServiceRequestStatus.AWAITING_CONFIRMATION },
        data: { status: ServiceRequestStatus.COMPLETED, completedAt: expect.any(Date) },
      });
      expect(mockEventEmitter.emit).toHaveBeenCalledWith(
        EVENTS.SERVICE_REQUEST_COMPLETED,
        expect.objectContaining({
          serviceRequestId: requestId,
          handymanProfileId: 'profile-1',
          customerId: userId,
        }),
      );
    });

    it('should throw ForbiddenException when a concurrent confirmation already changed the status', async () => {
      const awaitingConfirmation = {
        ...mockRequest,
        status: ServiceRequestStatus.AWAITING_CONFIRMATION,
        assignedHandymanId: 'profile-1',
      };
      mockRequestRepo.findById.mockResolvedValue(awaitingConfirmation);
      mockPrisma.serviceRequest.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.confirmCompletion(requestId, userId)).rejects.toThrow(
        ForbiddenException,
      );
      expect(mockEventEmitter.emit).not.toHaveBeenCalled();
    });

    it('should throw ForbiddenException when not AWAITING_CONFIRMATION', async () => {
      mockRequestRepo.findById.mockResolvedValue(mockRequest); // status is OPEN

      await expect(service.confirmCompletion(requestId, userId)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should throw ForbiddenException when handyman marked complete but a different customer confirms', async () => {
      const awaitingConfirmation = {
        ...mockRequest,
        status: ServiceRequestStatus.AWAITING_CONFIRMATION,
      };
      mockRequestRepo.findById.mockResolvedValue(awaitingConfirmation);

      await expect(service.confirmCompletion(requestId, otherUserId)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should throw ForbiddenException when still IN_PROGRESS (handyman has not marked complete yet)', async () => {
      const inProgress = {
        ...mockRequest,
        status: ServiceRequestStatus.IN_PROGRESS,
      };
      mockRequestRepo.findById.mockResolvedValue(inProgress);

      await expect(service.confirmCompletion(requestId, userId)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should throw ResourceNotFoundException when request not found', async () => {
      mockRequestRepo.findById.mockResolvedValue(null);

      await expect(service.confirmCompletion('nonexistent', userId)).rejects.toThrow(
        ResourceNotFoundException,
      );
    });
  });
});
