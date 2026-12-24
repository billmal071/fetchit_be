import { UserStatus } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { RefreshSessionRepository } from './refresh-session.repository';

const session = { userId: 'u1', tokenHash: 'th', expiresAt: new Date('2030-01-01') };

const makeRepo = (current: Record<string, unknown> | null) => {
  // Every DB call is appended to `calls`, so tests can assert lock ordering.
  const calls: string[] = [];
  const tx = {
    $executeRawUnsafe: jest.fn(async () => 0),
    $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
      calls.push(strings.join('?').includes('FOR NO KEY UPDATE') ? 'lock-user' : 'query');
      return [];
    }),
    user: {
      findUnique: jest.fn(async () => {
        calls.push('user.findUnique');
        return current;
      }),
    },
    refreshSession: {
      create: jest.fn(async () => {
        calls.push('refreshSession.create');
        return {};
      }),
    },
  };
  const prisma = {
    $transaction: jest.fn(async (cb: (t: typeof tx) => unknown, _opts?: unknown) => cb(tx)),
  };
  return {
    tx,
    calls,
    prisma,
    repo: new RefreshSessionRepository(prisma as unknown as PrismaService),
  };
};

const activeUser = (overrides: Record<string, unknown> = {}) => ({
  password: 'old-hash',
  status: UserStatus.ACTIVE,
  emailVerified: true,
  deletedAt: null,
  ...overrides,
});

describe('RefreshSessionRepository.createForLogin', () => {
  it('locks the user row, re-reads it, then inserts the session', async () => {
    const { tx, calls, prisma, repo } = makeRepo(activeUser());

    await expect(repo.createForLogin(session, 'old-hash')).resolves.toBe('created');

    expect(calls).toEqual(['lock-user', 'user.findUnique', 'refreshSession.create']);
    expect(tx.$queryRaw.mock.calls[0].slice(1)).toEqual(['u1']);
    expect(tx.refreshSession.create).toHaveBeenCalledWith({
      data: { user: { connect: { id: 'u1' } }, tokenHash: 'th', expiresAt: session.expiresAt },
    });
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      maxWait: 5_000,
      timeout: 10_000,
    });
  });

  it('inserts nothing when a password reset changed the hash after the password check', async () => {
    // The reset committed while this login was waiting for the lock; the
    // re-read under the lock sees the new hash.
    const { tx, calls, repo } = makeRepo(activeUser({ password: 'new-hash' }));

    await expect(repo.createForLogin(session, 'old-hash')).resolves.toBe('credentials_changed');

    expect(calls).toEqual(['lock-user', 'user.findUnique']);
    expect(tx.refreshSession.create).not.toHaveBeenCalled();
  });

  it.each([
    ['the user is gone', null],
    ['the user was soft-deleted', activeUser({ deletedAt: new Date() })],
  ])('reports credentials_changed when %s', async (_label, current) => {
    const { tx, repo } = makeRepo(current);

    await expect(repo.createForLogin(session, 'old-hash')).resolves.toBe('credentials_changed');
    expect(tx.refreshSession.create).not.toHaveBeenCalled();
  });

  it.each([
    ['suspended', activeUser({ status: UserStatus.SUSPENDED })],
    ['unverified', activeUser({ emailVerified: false })],
  ])('reports not_active when the account is %s', async (_label, current) => {
    const { tx, repo } = makeRepo(current);

    await expect(repo.createForLogin(session, 'old-hash')).resolves.toBe('not_active');
    expect(tx.refreshSession.create).not.toHaveBeenCalled();
  });
});
