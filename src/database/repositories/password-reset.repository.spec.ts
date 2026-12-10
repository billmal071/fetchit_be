import { PrismaService } from '../prisma.service';
import { PasswordResetRepository } from './password-reset.repository';

const makeRepo = (consumedCount: number) => {
  const tx = {
    passwordReset: { updateMany: jest.fn(async () => ({ count: consumedCount })) },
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
      data: { password: 'hash' },
    });
    expect(tx.refreshSession.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
  });

  it('fails the second concurrent attempt without touching the password or sessions', async () => {
    const { tx, repo } = makeRepo(0);

    await expect(repo.resetPasswordWithToken('t1', 'u1', 'hash')).rejects.toThrow();

    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.refreshSession.updateMany).not.toHaveBeenCalled();
  });
});
