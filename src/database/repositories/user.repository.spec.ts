import { AuthProvider, User, UserStatus } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { UserRepository } from './user.repository';

/**
 * Decisions made while linking a Google account. The transaction is a mock, so
 * these show what is written for each kind of account and that the row is
 * locked before it is read; user.repository.integration.spec.ts runs the same
 * operation, and its races, against real Postgres.
 */
describe('UserRepository.linkGoogleAccount', () => {
  const GOOGLE = { googleId: 'g1', email: 'a@b.com', avatar: 'https://pic' };
  const verifiedUser = {
    id: 'u1',
    email: 'a@b.com',
    googleId: null,
    provider: AuthProvider.LOCAL,
    status: UserStatus.ACTIVE,
    emailVerified: true,
    deletedAt: null,
  } as User;
  const unverifiedUser = { ...verifiedUser, status: UserStatus.PENDING, emailVerified: false };

  const setup = (current: User | null) => {
    const calls: string[] = [];
    const tx = {
      $executeRawUnsafe: jest.fn(),
      $queryRaw: jest.fn(async () => void calls.push('lock')),
      user: {
        findUnique: jest.fn(async () => {
          calls.push('read');
          return current;
        }),
        update: jest.fn(async ({ data }) => ({ ...current, ...data })),
        updateMany: jest.fn(async () => {
          calls.push('cutoff');
          return { count: 1 };
        }),
      },
      refreshSession: {
        updateMany: jest.fn(async () => {
          calls.push('revoke');
          return { count: 1 };
        }),
      },
    };
    const prisma = { $transaction: jest.fn((run: (t: typeof tx) => unknown) => run(tx)) };
    return { tx, calls, repository: new UserRepository(prisma as unknown as PrismaService) };
  };

  it('locks the row before reading it', async () => {
    const { repository, calls } = setup(verifiedUser);

    await repository.linkGoogleAccount('u1', GOOGLE);

    expect(calls).toEqual(['lock', 'read']);
  });

  it('revokes sessions before moving the cutoff', async () => {
    const { repository, calls } = setup(unverifiedUser);

    await repository.linkGoogleAccount('u1', GOOGLE);

    expect(calls).toEqual(['lock', 'read', 'revoke', 'cutoff']);
  });

  it('removes the password, phone, sessions and older tokens of an unverified account', async () => {
    const { repository, tx } = setup(unverifiedUser);

    const result = await repository.linkGoogleAccount('u1', GOOGLE);

    expect(result).toMatchObject({ outcome: 'linked', credentialsCleared: true });
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: {
        googleId: 'g1',
        avatar: 'https://pic',
        emailVerified: true,
        status: UserStatus.ACTIVE,
        password: null,
        phone: null,
      },
    });
    expect(tx.user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { tokensValidAfter: expect.any(Date) } }),
    );
    expect(tx.refreshSession.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
  });

  it('keeps the credentials of a verified account', async () => {
    const { repository, tx } = setup(verifiedUser);

    const result = await repository.linkGoogleAccount('u1', GOOGLE);

    expect(result).toMatchObject({ outcome: 'linked', credentialsCleared: false });
    const { data } = tx.user.update.mock.calls[0][0];
    expect(data).not.toHaveProperty('password');
    expect(data).not.toHaveProperty('phone');
    expect(tx.user.updateMany).not.toHaveBeenCalled();
    expect(tx.refreshSession.updateMany).not.toHaveBeenCalled();
  });

  it.each<[string, User | null, string]>([
    ['suspended', { ...verifiedUser, status: UserStatus.SUSPENDED }, 'not_active'],
    ['deactivated', { ...verifiedUser, status: UserStatus.INACTIVE }, 'not_active'],
    [
      'linked to another Google account',
      { ...verifiedUser, googleId: 'g2' },
      'other_google_account',
    ],
    ['Google-only with no id', { ...verifiedUser, provider: 'GOOGLE' }, 'other_google_account'],
    ['deleted', { ...verifiedUser, deletedAt: new Date() }, 'not_found'],
    ['using another email by now', { ...verifiedUser, email: 'c@d.com' }, 'not_found'],
    ['missing', null, 'not_found'],
  ])('writes nothing when the account is %s', async (_case, current, outcome) => {
    const { repository, tx } = setup(current);

    await expect(repository.linkGoogleAccount('u1', GOOGLE)).resolves.toEqual({ outcome });

    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.user.updateMany).not.toHaveBeenCalled();
    expect(tx.refreshSession.updateMany).not.toHaveBeenCalled();
  });

  it('leaves an account already linked to this Google account untouched', async () => {
    const linked = { ...verifiedUser, googleId: 'g1' };
    const { repository, tx } = setup(linked);

    await expect(repository.linkGoogleAccount('u1', GOOGLE)).resolves.toEqual({
      outcome: 'already_linked',
      user: linked,
    });
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.refreshSession.updateMany).not.toHaveBeenCalled();
  });
});
