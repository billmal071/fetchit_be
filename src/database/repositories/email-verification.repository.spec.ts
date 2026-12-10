import { PrismaService } from '../prisma.service';
import { EmailVerificationRepository } from './email-verification.repository';

const makeRepo = (consumedCount: number) => {
  const tx = {
    emailVerification: { updateMany: jest.fn(async () => ({ count: consumedCount })) },
    user: { update: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })) },
  };
  const prisma = { $transaction: jest.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)) };
  return { tx, repo: new EmailVerificationRepository(prisma as unknown as PrismaService) };
};

describe('EmailVerificationRepository.verifyAndActivateUser', () => {
  it('verifies email and only promotes PENDING users, so SUSPENDED stays suspended', async () => {
    const { tx, repo } = makeRepo(1);

    await repo.verifyAndActivateUser('t1', 'u1');

    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { emailVerified: true },
    });
    expect(tx.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'u1', status: 'PENDING' },
      data: { status: 'ACTIVE' },
    });
  });

  it('fails when the token was already consumed concurrently', async () => {
    const { tx, repo } = makeRepo(0);

    await expect(repo.verifyAndActivateUser('t1', 'u1')).rejects.toThrow();

    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.user.updateMany).not.toHaveBeenCalled();
  });
});
