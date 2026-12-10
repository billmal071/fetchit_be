import { BadRequestException } from '@/common/exceptions';
import { ERROR_MESSAGES } from '@/common/constants';
import { PrismaService } from '../prisma.service';
import { PasswordResetRepository } from './password-reset.repository';

const makeRepo = (consumedCount: number, row: unknown = null) => {
  const tx = {
    passwordReset: {
      updateMany: jest.fn(async () => ({ count: consumedCount })),
      findUnique: jest.fn(async () => row),
    },
    user: { update: jest.fn(async () => ({})) },
    refreshSession: { updateMany: jest.fn(async () => ({ count: 2 })) },
  };
  const prisma = { $transaction: jest.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)) };
  return { tx, repo: new PasswordResetRepository(prisma as unknown as PrismaService) };
};

describe('PasswordResetRepository.resetPasswordWithToken', () => {
  it('consumes the token atomically, sets the password and revokes all sessions', async () => {
    const { tx, repo } = makeRepo(1);

    await repo.resetPasswordWithToken('t1', 'u1', 'hash');

    expect(tx.passwordReset.updateMany).toHaveBeenCalledWith({
      where: { id: 't1', usedAt: null, expiresAt: { gt: expect.any(Date) } },
      data: { usedAt: expect.any(Date) },
    });
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { password: 'hash', tokensValidAfter: expect.any(Date) },
    });
    expect(tx.refreshSession.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
  });

  it('fails the second concurrent attempt with TOKEN_ALREADY_USED, touching nothing else', async () => {
    const { tx, repo } = makeRepo(0, {
      usedAt: new Date(),
      expiresAt: new Date(Date.now() + 1000),
    });

    await expect(repo.resetPasswordWithToken('t1', 'u1', 'hash')).rejects.toThrow(
      new BadRequestException(ERROR_MESSAGES.TOKEN_ALREADY_USED),
    );

    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.refreshSession.updateMany).not.toHaveBeenCalled();
  });

  it('reports TOKEN_EXPIRED when the token expired before consumption', async () => {
    const { repo } = makeRepo(0, { usedAt: null, expiresAt: new Date(Date.now() - 1000) });

    await expect(repo.resetPasswordWithToken('t1', 'u1', 'hash')).rejects.toThrow(
      new BadRequestException(ERROR_MESSAGES.TOKEN_EXPIRED),
    );
  });

  it('reports TOKEN_INVALID when the token row is gone', async () => {
    const { repo } = makeRepo(0, null);

    await expect(repo.resetPasswordWithToken('t1', 'u1', 'hash')).rejects.toThrow(
      new BadRequestException(ERROR_MESSAGES.TOKEN_INVALID),
    );
  });
});
