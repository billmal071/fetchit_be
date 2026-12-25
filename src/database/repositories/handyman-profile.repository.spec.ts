import { VerificationStatus } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { HandymanProfileRepository } from './handyman-profile.repository';
import { HandymanDocumentRepository } from './handyman-document.repository';

describe('HandymanProfileRepository.transitionVerificationStatus', () => {
  const updateMany = jest.fn();
  const repo = new HandymanProfileRepository({
    handymanProfile: { updateMany },
  } as unknown as PrismaService);

  beforeEach(() => updateMany.mockReset().mockResolvedValue({ count: 1 }));

  it('only matches a profile still in one of the expected statuses', async () => {
    await repo.transitionVerificationStatus(
      'p1',
      [VerificationStatus.DOCUMENTS_SUBMITTED],
      VerificationStatus.VERIFIED,
      'admin-1',
      null,
    );

    expect(updateMany.mock.calls[0][0].where).toEqual({
      id: 'p1',
      verificationStatus: { in: [VerificationStatus.DOCUMENTS_SUBMITTED] },
    });
  });

  it('binds the update to the submission that was read when given its updatedAt', async () => {
    const seen = new Date('2026-12-10T10:00:00Z');
    await repo.transitionVerificationStatus(
      'p1',
      [VerificationStatus.DOCUMENTS_SUBMITTED],
      VerificationStatus.VERIFIED,
      'admin-1',
      null,
      seen,
    );

    expect(updateMany.mock.calls[0][0].where.updatedAt).toEqual(seen);
  });

  it('clears the rejection reason on approve and stamps verifiedAt', async () => {
    await repo.transitionVerificationStatus(
      'p1',
      [VerificationStatus.DOCUMENTS_SUBMITTED],
      VerificationStatus.VERIFIED,
      'admin-1',
      null,
    );

    const { data } = updateMany.mock.calls[0][0];
    expect(data.rejectionReason).toBeNull();
    expect(data.verificationStatus).toBe(VerificationStatus.VERIFIED);
    expect(data.verifiedAt).toBeInstanceOf(Date);
    expect(data.submittedAt).toBeUndefined();
  });

  it('stamps submittedAt when moving to DOCUMENTS_SUBMITTED', async () => {
    await repo.transitionVerificationStatus(
      'p1',
      [VerificationStatus.PROFILE_COMPLETE, VerificationStatus.REJECTED],
      VerificationStatus.DOCUMENTS_SUBMITTED,
    );

    expect(updateMany.mock.calls[0][0].data.submittedAt).toBeInstanceOf(Date);
  });

  it('reports whether a row matched', async () => {
    updateMany.mockResolvedValue({ count: 0 });
    await expect(
      repo.transitionVerificationStatus(
        'p1',
        [VerificationStatus.DOCUMENTS_SUBMITTED],
        VerificationStatus.VERIFIED,
      ),
    ).resolves.toBe(false);
  });
});

describe('HandymanProfileRepository.bumpVersion', () => {
  const update = jest.fn();
  const repo = new HandymanProfileRepository({
    handymanProfile: { update },
  } as unknown as PrismaService);

  beforeEach(() => update.mockReset().mockResolvedValue({ id: 'p1' }));

  it('changes only updatedAt, to a value strictly later than the previous one', async () => {
    const previous = new Date(Date.now() + 60_000);

    await repo.bumpVersion('p1', previous);

    expect(update).toHaveBeenCalledWith({
      where: { id: 'p1' },
      data: { updatedAt: new Date(previous.getTime() + 1) },
    });
  });

  it('also records submittedAt for a profile submitted before that column existed', async () => {
    const previous = new Date('2026-01-10T09:00:00.000Z');

    await repo.bumpVersion('p1', previous, undefined, previous);

    const { data } = update.mock.calls[0][0];
    expect(data.submittedAt).toEqual(previous);
    expect(data.updatedAt.getTime()).toBeGreaterThan(previous.getTime());
  });
});

describe('HandymanDocumentRepository.deleteByIdAndProfileId', () => {
  const deleteMany = jest.fn();
  const repo = new HandymanDocumentRepository({
    handymanDocument: { deleteMany },
  } as unknown as PrismaService);

  it('deletes only while the profile is in an allowed status, in one statement', async () => {
    deleteMany.mockResolvedValue({ count: 0 });

    const deleted = await repo.deleteByIdAndProfileId('d1', 'p1', [VerificationStatus.REJECTED]);

    expect(deleted).toBe(false);
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        id: 'd1',
        handymanProfileId: 'p1',
        handymanProfile: { verificationStatus: { in: [VerificationStatus.REJECTED] } },
      },
    });
  });
});
