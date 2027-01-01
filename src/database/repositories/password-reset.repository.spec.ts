import { BadRequestException } from '@/common/exceptions';
import { ERROR_MESSAGES } from '@/common/constants';
import { PrismaService } from '../prisma.service';
import { PasswordResetRepository } from './password-reset.repository';

const makeRepo = (consumedCount: number, row: unknown = null) => {
  // Every DB call is appended to `calls`, so tests can assert lock ordering.
  const calls: string[] = [];
  const track = <T>(name: string, result: T) =>
    jest.fn(async (..._args: unknown[]) => {
      calls.push(name);
      return result;
    });
  const tx = {
    $executeRawUnsafe: track('set-local', 0),
    $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
      calls.push(strings.join('?').includes('FOR NO KEY UPDATE') ? 'lock-user' : 'query');
      return [];
    }),
    passwordReset: {
      updateMany: track('passwordReset.updateMany', { count: consumedCount }),
      findUnique: track('passwordReset.findUnique', row),
    },
    user: {
      update: track('user.update', {}),
      updateMany: track('user.updateMany', { count: 1 }),
    },
    refreshSession: { updateMany: track('refreshSession.updateMany', { count: 2 }) },
  };
  const prisma = {
    $transaction: jest.fn(async (cb: (t: typeof tx) => unknown, _opts?: unknown) => cb(tx)),
  };
  return {
    tx,
    calls,
    prisma,
    repo: new PasswordResetRepository(prisma as unknown as PrismaService),
  };
};

describe('PasswordResetRepository.resetPasswordWithToken', () => {
  it('consumes the token atomically, sets the password, and ends all sessions and access tokens', async () => {
    const { tx, repo } = makeRepo(1);

    await repo.resetPasswordWithToken('t1', 'u1', 'hash');

    expect(tx.passwordReset.updateMany).toHaveBeenCalledWith({
      where: { id: 't1', usedAt: null, expiresAt: { gt: expect.any(Date) } },
      data: { usedAt: expect.any(Date) },
    });
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { password: 'hash' },
    });
    expect(tx.refreshSession.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(tx.user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'u1' }),
        data: { tokensValidAfter: expect.any(Date) },
      }),
    );
  });

  it('takes the user row lock before consuming the token and changing the password', async () => {
    const { tx, calls, prisma, repo } = makeRepo(1);

    await repo.resetPasswordWithToken('t1', 'u1', 'hash');

    // Same lock createForLogin takes, held for the whole transaction, so a
    // login that verified the old password cannot insert a session after
    // this reset's revoke.
    expect(calls.filter((c) => c !== 'set-local')).toEqual([
      'lock-user',
      'passwordReset.updateMany',
      'user.update',
      'refreshSession.updateMany',
      'user.updateMany',
    ]);
    expect(tx.$queryRaw.mock.calls[0].slice(1)).toEqual(['u1']);
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      maxWait: 5_000,
      timeout: 10_000,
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
    expect(tx.user.updateMany).not.toHaveBeenCalled();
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
