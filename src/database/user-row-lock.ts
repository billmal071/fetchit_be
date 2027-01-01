import { Prisma } from '@prisma/client';

/**
 * Options for a transaction that holds the user row lock. Prisma rolls the
 * transaction back once `timeout` elapses; `maxWait` bounds the wait for a
 * pooled connection.
 */
export const USER_ROW_LOCK_TX_OPTIONS = { maxWait: 5_000, timeout: 10_000 } as const;

/**
 * Lock one `users` row until the surrounding transaction commits.
 *
 * Login (issuing a refresh session) and password reset (changing the password
 * and revoking every session) both take this lock first, so they serialise:
 * a login that checked the old password either commits its session before the
 * reset (and the reset then revokes it) or waits and re-reads the new hash
 * (and is refused). Linking a Google account (which may drop the password and
 * every session) takes it too, for the same reason.
 *
 * FOR NO KEY UPDATE serialises those paths but does not block foreign-key
 * checks (FOR KEY SHARE) from rows that reference the user.
 *
 * Time bounds, enforced on the server so a stalled holder cannot pin pooled
 * connections: `lock_timeout` for the lock wait, `statement_timeout` for any
 * running statement, `idle_in_transaction_session_timeout` for a client that
 * goes silent. All are SET LOCAL, so they end with the transaction. There is
 * deliberately no caller-side deadline racing the transaction: the promise
 * settles only with the real outcome.
 *
 * Call only from inside `$transaction(..., USER_ROW_LOCK_TX_OPTIONS)`, and keep
 * the transaction to DB work only.
 */
export async function lockUserRow(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '5s'`);
  await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '8s'`);
  await tx.$executeRawUnsafe(`SET LOCAL idle_in_transaction_session_timeout = '10s'`);
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
}
