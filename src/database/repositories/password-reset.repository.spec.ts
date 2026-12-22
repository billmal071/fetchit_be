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
      create: track('passwordReset.create', { id: 'new' }),
    },
    user: { update: track('user.update', {}) },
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
  it('consumes the token atomically, sets the password and revokes all sessions', async () => {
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
  });

  it('takes the user row lock before consuming the token and changing the password', async () => {
    const { tx, calls, prisma, repo } = makeRepo(1);

    await repo.resetPasswordWithToken('t1', 'u1', 'hash');

    // Same lock createForLogin takes, held for the whole transaction, so a
    // login that verified the old password cannot insert a session after
    // this reset's revoke. User row before token row matches issueToken, so
    // the two cannot deadlock.
    expect(calls.filter((c) => c !== 'set-local')).toEqual([
      'lock-user',
      'passwordReset.updateMany',
      'user.update',
      'refreshSession.updateMany',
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

describe('PasswordResetRepository.issueToken', () => {
  it('invalidates earlier unused tokens and inserts the new one under the user row lock', async () => {
    const { tx, calls, prisma, repo } = makeRepo(1);
    const expiresAt = new Date(Date.now() + 3_600_000);

    await expect(repo.issueToken('u1', 'tok', expiresAt)).resolves.toEqual({ id: 'new' });

    // Two concurrent requests serialise on the lock, so the second one's
    // invalidate sees the first one's committed token: one live token left.
    expect(calls.filter((c) => c !== 'set-local')).toEqual([
      'lock-user',
      'passwordReset.updateMany',
      'passwordReset.create',
    ]);
    expect(tx.$queryRaw.mock.calls[0].slice(1)).toEqual(['u1']);
    expect(tx.passwordReset.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', usedAt: null },
      data: { usedAt: expect.any(Date) },
    });
    expect(tx.passwordReset.create).toHaveBeenCalledWith({
      data: { token: 'tok', expiresAt, user: { connect: { id: 'u1' } } },
    });
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      maxWait: 5_000,
      timeout: 10_000,
    });
  });
});
