import { Prisma } from '@prisma/client';

/**
 * The only sanctioned writer of users.tokensValidAfter. The cutoff must be
 * monotonic: JS samples the timestamp before the statement waits on the row
 * lock, so an unguarded write could overwrite a concurrent writer's later
 * cutoff with an older one and revive access tokens it revoked. The
 * conditional write only advances the column (null or strictly older).
 * Call inside the caller's transaction.
 */
export async function advanceTokensValidAfter(
  tx: Pick<Prisma.TransactionClient, 'user'>,
  userId: string,
  cutoff: Date = new Date(),
): Promise<void> {
  await tx.user.updateMany({
    where: {
      id: userId,
      OR: [{ tokensValidAfter: null }, { tokensValidAfter: { lt: cutoff } }],
    },
    data: { tokensValidAfter: cutoff },
  });
}
