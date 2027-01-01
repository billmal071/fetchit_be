/**
 * Real-Postgres checks for the auth one-time-token and login/reset races:
 * concurrent password-reset redemption, concurrent email-verification
 * redemption, and a login (issuing a refresh session with the hash it
 * verified) racing a password reset. The unit specs only show call order on
 * mocks; these run truly concurrent transactions.
 *
 * They insert and delete rows, so they run only when a THROWAWAY database
 * with the migrations applied is configured; otherwise they are skipped.
 * INTEGRATION_TEST_DATABASE_URL is preferred; SHOPPING_TEST_DATABASE_URL (the
 * name CI already exports for the shopping integration suite) also works.
 *
 *   INTEGRATION_TEST_DATABASE_URL=postgresql://user@localhost:5432/scratch npx jest auth-tokens.repository.integration
 */
import { randomBytes, randomUUID } from 'crypto';
import { Prisma, PrismaClient, UserStatus } from '@prisma/client';
import { BadRequestException } from '@/common/exceptions';
import { ERROR_MESSAGES } from '@/common/constants';
import { PrismaService } from '../prisma.service';
import { EmailVerificationRepository } from './email-verification.repository';
import { PasswordResetRepository } from './password-reset.repository';
import { RefreshSessionRepository } from './refresh-session.repository';

const url = process.env.INTEGRATION_TEST_DATABASE_URL ?? process.env.SHOPPING_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

/**
 * The widest test holds the user row on one connection while a reset and a
 * login each wait on it in their own transaction, and the concurrent
 * redemption tests open six transactions at once. Pin the pool size so these
 * stay concurrent whatever the URL or the machine's default pool would be.
 * AUTH_TOKENS_IT_POOL overrides it (e.g. 3, to prove the lock observer
 * below does not depend on a spare pool connection).
 */
const TX_POOL = Number(process.env.AUTH_TOKENS_IT_POOL ?? 10);

// Names this suite's connections, so that waiting for a blocked statement never
// counts one from another suite running against the same database.
const APP_NAME = `auth-it-${randomUUID().slice(0, 8)}`;

// The suite body still runs (to register skipped tests) when no URL is set.
const withConnectionLimit = (base: string | undefined, limit: number): string | undefined => {
  if (!base) return undefined;
  const u = new URL(base);
  u.searchParams.set('connection_limit', String(limit));
  u.searchParams.set('application_name', APP_NAME);
  return u.toString();
};

suite('auth token repositories (real Postgres)', () => {
  jest.setTimeout(60_000);

  const db = new PrismaClient({ datasourceUrl: withConnectionLimit(url, TX_POOL) });
  // Lock observation runs on its own connection so it never waits behind the
  // transactions it is watching for a slot in their pool.
  const observer = new PrismaClient({ datasourceUrl: withConnectionLimit(url, 1) });
  const prisma = db as unknown as PrismaService;
  const resets = new PasswordResetRepository(prisma);
  const verifications = new EmailVerificationRepository(prisma);
  const sessions = new RefreshSessionRepository(prisma);
  const run = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  let seq = 0;

  const OLD_HASH = '$2b$10$old-password-hash';
  const NEW_HASH = '$2b$10$new-password-hash';
  const ALREADY_USED = new BadRequestException(ERROR_MESSAGES.TOKEN_ALREADY_USED).message;

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  const makeUser = async (data: Partial<Prisma.UserCreateInput> = {}): Promise<string> => {
    const tag = `auth-${run}-${seq++}`;
    const user = await db.user.create({
      data: {
        username: tag,
        email: `${tag}@example.test`,
        password: OLD_HASH,
        status: UserStatus.ACTIVE,
        emailVerified: true,
        ...data,
      },
    });
    userIds.push(user.id);
    return user.id;
  };

  const inAnHour = () => new Date(Date.now() + 60 * 60_000);
  const token = () => randomBytes(32).toString('hex');

  /**
   * Hold the user row lock from a SECOND connection until released. `ready`
   * resolves once the lock is held; `done` settles when that transaction ends.
   */
  const holdUserRow = (userId: string) => {
    let release!: () => void;
    let signalReady!: () => void;
    const ready = new Promise<void>((resolve) => (signalReady = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const done = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
        signalReady();
        await released;
      },
      { timeout: 15_000, maxWait: 5_000 },
    );
    return { ready: Promise.race([ready, done]), release, done };
  };

  /** Wait until at least `n` other backends are blocked on a lock in a statement mentioning `text`. */
  const untilBlocked = async (text: string, n = 1): Promise<void> => {
    for (let i = 0; i < 200; i++) {
      const rows = await observer.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM pg_stat_activity
        WHERE application_name = ${APP_NAME} AND wait_event_type = 'Lock'
          AND query ILIKE ${`%${text}%`} AND pid <> pg_backend_pid()`;
      if (Number(rows[0].n) >= n) return;
      await sleep(25);
    }
    throw new Error(`fewer than ${n} statements ever blocked on ${text}`);
  };

  const liveSessions = (userId: string) =>
    db.refreshSession.count({ where: { userId, revokedAt: null } });

  const loginWithOldHash = (userId: string) =>
    sessions.createForLogin(
      { userId, tokenHash: `${run}-${token()}`, expiresAt: inAnHour() },
      OLD_HASH,
    );

  beforeAll(async () => {
    await Promise.all([db.$connect(), observer.$connect()]);
  });

  afterAll(async () => {
    try {
      // Cascades password_resets, email_verifications and refresh_sessions.
      await db.user.deleteMany({ where: { id: { in: userIds } } });
    } finally {
      await Promise.all([db.$disconnect(), observer.$disconnect()]);
    }
  });

  describe('password-reset redemption', () => {
    it('lets exactly one of several concurrent redemptions of one token succeed', async () => {
      for (let round = 0; round < 5; round++) {
        const userId = await makeUser();
        const row = await db.passwordReset.create({
          data: { token: token(), expiresAt: inAnHour(), userId },
        });

        const results = await Promise.allSettled(
          Array.from({ length: 6 }, (_, i) =>
            resets.resetPasswordWithToken(row.id, userId, `${NEW_HASH}-${i}`),
          ),
        );

        const won = results.filter((r) => r.status === 'fulfilled');
        const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        expect(won).toHaveLength(1);
        expect(lost).toHaveLength(5);
        for (const r of lost) {
          expect(r.reason).toBeInstanceOf(BadRequestException);
          expect((r.reason as Error).message).toBe(ALREADY_USED);
        }

        // The stored password is the winner's, not a later loser's.
        const winner = results.findIndex((r) => r.status === 'fulfilled');
        const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
        expect(user.password).toBe(`${NEW_HASH}-${winner}`);
        const token_ = await db.passwordReset.findUniqueOrThrow({ where: { id: row.id } });
        expect(token_.usedAt).not.toBeNull();
      }
    });
  });

  describe('email-verification redemption', () => {
    it('lets exactly one of several concurrent redemptions of one token succeed', async () => {
      for (let round = 0; round < 5; round++) {
        const userId = await makeUser({ status: UserStatus.PENDING, emailVerified: false });
        const row = await db.emailVerification.create({
          data: { token: token(), expiresAt: inAnHour(), userId },
        });

        const results = await Promise.allSettled(
          Array.from({ length: 6 }, () => verifications.verifyAndActivateUser(row.id, userId)),
        );

        const won = results.filter((r) => r.status === 'fulfilled');
        const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        expect(won).toHaveLength(1);
        expect(lost).toHaveLength(5);
        for (const r of lost) {
          expect(r.reason).toBeInstanceOf(BadRequestException);
          expect((r.reason as Error).message).toBe(ALREADY_USED);
        }

        const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
        expect(user.emailVerified).toBe(true);
        expect(user.status).toBe(UserStatus.ACTIVE);
      }
    });
  });

  describe('login racing a password reset', () => {
    const resetToken = async (userId: string) =>
      (await db.passwordReset.create({ data: { token: token(), expiresAt: inAnHour(), userId } }))
        .id;

    it('refuses a login that verified the old hash once the reset has committed', async () => {
      const userId = await makeUser();
      await resets.resetPasswordWithToken(await resetToken(userId), userId, NEW_HASH);

      await expect(loginWithOldHash(userId)).resolves.toBe('credentials_changed');
      expect(await liveSessions(userId)).toBe(0);
    });

    it('revokes a session a login committed before the reset', async () => {
      const userId = await makeUser();
      await expect(loginWithOldHash(userId)).resolves.toBe('created');
      expect(await liveSessions(userId)).toBe(1);

      await resets.resetPasswordWithToken(await resetToken(userId), userId, NEW_HASH);

      expect(await liveSessions(userId)).toBe(0);
    });

    it('moves the token cutoff forward, and only for the user who reset', async () => {
      const userId = await makeUser();
      const bystander = await makeUser();
      const before = Date.now();

      await resets.resetPasswordWithToken(await resetToken(userId), userId, NEW_HASH);

      const cutoff = async (id: string) =>
        (await db.user.findUniqueOrThrow({ where: { id } })).tokensValidAfter;
      expect((await cutoff(userId))?.getTime()).toBeGreaterThanOrEqual(before);
      expect(await cutoff(bystander)).toBeNull();
    });

    it('leaves the cutoff alone when the reset is refused', async () => {
      const userId = await makeUser();
      const tokenId = await resetToken(userId);
      await db.passwordReset.update({ where: { id: tokenId }, data: { usedAt: new Date() } });

      await expect(resets.resetPasswordWithToken(tokenId, userId, NEW_HASH)).rejects.toThrow(
        ALREADY_USED,
      );

      const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
      expect(user.tokensValidAfter).toBeNull();
      expect(user.password).toBe(OLD_HASH);
    });

    it('reset queued ahead of a login on the user row: the login re-reads the new hash and is refused', async () => {
      const userId = await makeUser();
      const tokenId = await resetToken(userId);
      const holder = holdUserRow(userId);
      await holder.ready;

      // Both block on the user row lock; the reset queues first.
      const reset = resets.resetPasswordWithToken(tokenId, userId, NEW_HASH);
      await untilBlocked('FOR NO KEY UPDATE', 1);
      const login = loginWithOldHash(userId);
      await untilBlocked('FOR NO KEY UPDATE', 2);
      holder.release();
      await holder.done;

      await expect(reset).resolves.toBeUndefined();
      await expect(login).resolves.toBe('credentials_changed');
      expect(await liveSessions(userId)).toBe(0);
    });

    it('login queued ahead of a reset on the user row: its session is revoked by the reset', async () => {
      const userId = await makeUser();
      const tokenId = await resetToken(userId);
      const holder = holdUserRow(userId);
      await holder.ready;

      const login = loginWithOldHash(userId);
      await untilBlocked('FOR NO KEY UPDATE', 1);
      const reset = resets.resetPasswordWithToken(tokenId, userId, NEW_HASH);
      await untilBlocked('FOR NO KEY UPDATE', 2);
      holder.release();
      await holder.done;

      await expect(login).resolves.toBe('created');
      await expect(reset).resolves.toBeUndefined();
      expect(await liveSessions(userId)).toBe(0);
    });

    it('never leaves a live session authenticated with the old hash under free-running concurrency', async () => {
      for (let round = 0; round < 15; round++) {
        const userId = await makeUser();
        const tokenId = await resetToken(userId);

        const [logins, reset] = await Promise.all([
          Promise.all(Array.from({ length: 3 }, () => loginWithOldHash(userId))),
          resets.resetPasswordWithToken(tokenId, userId, NEW_HASH),
        ]);

        expect(reset).toBeUndefined();
        for (const outcome of logins) expect(['created', 'credentials_changed']).toContain(outcome);
        // Every session the old hash obtained was committed before the reset
        // and then revoked by it; any later login was refused.
        expect(await liveSessions(userId)).toBe(0);
        const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
        expect(user.password).toBe(NEW_HASH);
      }
    });
  });
});
