import { BadRequestException } from '@/common/exceptions';
import { ERROR_MESSAGES } from '@/common/constants';
import { PrismaService } from '../prisma.service';
import { EmailVerificationRepository } from './email-verification.repository';

const makeRepo = (consumedCount: number, row: unknown = null) => {
  const tx = {
    emailVerification: {
      updateMany: jest.fn(async () => ({ count: consumedCount })),
      findUnique: jest.fn(async () => row),
    },
    user: { update: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })) },
  };
  const prisma = { $transaction: jest.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)) };
  return { tx, repo: new EmailVerificationRepository(prisma as unknown as PrismaService) };
};

describe('EmailVerificationRepository.verifyAndActivateUser', () => {
  it('verifies email and only promotes PENDING users, so SUSPENDED stays suspended', async () => {
    const { tx, repo } = makeRepo(1);

    await repo.verifyAndActivateUser('t1', 'u1');

    expect(tx.emailVerification.updateMany).toHaveBeenCalledWith({
      where: { id: 't1', usedAt: null, expiresAt: { gt: expect.any(Date) } },
      data: { usedAt: expect.any(Date) },
    });

    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { emailVerified: true },
    });
    expect(tx.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'u1', status: 'PENDING' },
      data: { status: 'ACTIVE' },
    });
  });

  it('fails with TOKEN_ALREADY_USED when consumed concurrently', async () => {
    const { tx, repo } = makeRepo(0, {
      usedAt: new Date(),
      expiresAt: new Date(Date.now() + 1000),
    });

    await expect(repo.verifyAndActivateUser('t1', 'u1')).rejects.toThrow(
      new BadRequestException(ERROR_MESSAGES.TOKEN_ALREADY_USED),
    );

    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.user.updateMany).not.toHaveBeenCalled();
  });

  it('fails with TOKEN_EXPIRED when the token expired before consumption', async () => {
    const { repo } = makeRepo(0, { usedAt: null, expiresAt: new Date(Date.now() - 1000) });

    await expect(repo.verifyAndActivateUser('t1', 'u1')).rejects.toThrow(
      new BadRequestException(ERROR_MESSAGES.TOKEN_EXPIRED),
    );
  });
});
