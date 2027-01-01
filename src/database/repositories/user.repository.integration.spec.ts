/**
 * Real-Postgres checks for linking a Google account: what survives the link,
 * which accounts are refused, and the races against a suspension, a password
 * login and a second callback.
 *
 * They insert and delete rows, so they run only when a THROWAWAY database with
 * the migrations applied is configured; otherwise they are skipped. Same
 * variables as auth-tokens.repository.integration.spec.ts:
 *
 *   INTEGRATION_TEST_DATABASE_URL=postgresql://user@localhost:5432/scratch npx jest user.repository.integration
 */
import { randomUUID } from 'crypto';
import { AuthProvider, Prisma, PrismaClient, UserStatus } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { RefreshSessionRepository } from './refresh-session.repository';
import { UserRepository } from './user.repository';

const url = process.env.INTEGRATION_TEST_DATABASE_URL ?? process.env.SHOPPING_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

// Names this suite's connections, so that waiting for a blocked statement never
// counts one from another suite running against the same database.
const APP_NAME = `link-it-${randomUUID().slice(0, 8)}`;

// The suite body still runs (to register skipped tests) when no URL is set.
const withConnectionLimit = (base: string | undefined, limit: number): string | undefined => {
  if (!base) return undefined;
  const u = new URL(base);
  u.searchParams.set('connection_limit', String(limit));
  u.searchParams.set('application_name', APP_NAME);
  return u.toString();
};

suite('UserRepository.linkGoogleAccount (real Postgres)', () => {
  jest.setTimeout(60_000);

  const db = new PrismaClient({ datasourceUrl: withConnectionLimit(url, 10) });
  // On its own connection, so it never waits behind the transactions it watches.
  const observer = new PrismaClient({ datasourceUrl: withConnectionLimit(url, 1) });
  const prisma = db as unknown as PrismaService;
  const users = new UserRepository(prisma);
  const sessions = new RefreshSessionRepository(prisma);

  const run = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  let seq = 0;

  const PASSWORD_HASH = '$2b$10$registered-password-hash';
  const UNVERIFIED = { status: UserStatus.PENDING, emailVerified: false };
  const inAnHour = () => new Date(Date.now() + 60 * 60_000);

  const makeUser = async (data: Partial<Prisma.UserCreateInput> = {}) => {
    const tag = `link-${run}-${seq++}`;
    const user = await db.user.create({
      data: {
        username: tag,
        email: `${tag}@example.test`,
        password: PASSWORD_HASH,
        phone: '+2348000000000',
        status: UserStatus.ACTIVE,
        emailVerified: true,
        ...data,
      },
    });
    userIds.push(user.id);
    await addSession(user.id);
    return { user, google: { googleId: `g-${tag}`, email: user.email } };
  };

  const addSession = (userId: string) =>
    sessions.create({ userId, tokenHash: `${run}-${randomUUID()}`, expiresAt: inAnHour() });

  const liveSessions = (userId: string) =>
    db.refreshSession.count({ where: { userId, revokedAt: null } });

  const reload = (userId: string) => db.user.findUniqueOrThrow({ where: { id: userId } });

  /** Hold the user row on another connection, run `write` there, then commit on release. */
  const holdUserRow = (
    userId: string,
    write: (tx: Prisma.TransactionClient) => Promise<unknown> = async () => undefined,
  ) => {
    let release!: () => void;
    let signalReady!: () => void;
    const ready = new Promise<void>((resolve) => (signalReady = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const done = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
        await write(tx);
        signalReady();
        await released;
      },
      { timeout: 15_000, maxWait: 5_000 },
    );
    return { ready: Promise.race([ready, done]), release, done };
  };

  /** Wait until at least `n` backends are blocked on the user row lock. */
  const untilBlocked = async (n: number): Promise<void> => {
    for (let i = 0; i < 200; i++) {
      const rows = await observer.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM pg_stat_activity
        WHERE application_name = ${APP_NAME} AND wait_event_type = 'Lock'
          AND query ILIKE '%FOR NO KEY UPDATE%' AND pid <> pg_backend_pid()`;
      if (Number(rows[0].n) >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`fewer than ${n} statements ever blocked on the user row`);
  };

  beforeAll(async () => {
    await Promise.all([db.$connect(), observer.$connect()]);
  });

  afterAll(async () => {
    try {
      // Cascades refresh_sessions.
      await db.user.deleteMany({ where: { id: { in: userIds } } });
    } finally {
      await Promise.all([db.$disconnect(), observer.$disconnect()]);
    }
  });

  it('drops everything the registrant could sign in with when the email was never verified', async () => {
    const { user, google } = await makeUser(UNVERIFIED);
    const before = Date.now();

    const result = await users.linkGoogleAccount(user.id, {
      ...google,
      avatar: 'https://pic',
    });

    expect(result).toMatchObject({ outcome: 'linked', credentialsCleared: true });
    const linked = await reload(user.id);
    // The caller gets the row as committed, including the new cutoff.
    expect(result).toMatchObject({ user: { tokensValidAfter: linked.tokensValidAfter } });
    expect(linked).toMatchObject({
      googleId: google.googleId,
      avatar: 'https://pic',
      emailVerified: true,
      status: UserStatus.ACTIVE,
      password: null,
      phone: null,
      username: user.username,
      // Stays LOCAL so "Forgot password" can set a new password.
      provider: AuthProvider.LOCAL,
    });
    expect(linked.tokensValidAfter?.getTime()).toBeGreaterThanOrEqual(before);
    expect(await liveSessions(user.id)).toBe(0);
  });

  it('keeps the password, phone and sessions of a verified account', async () => {
    const { user, google } = await makeUser();

    const result = await users.linkGoogleAccount(user.id, google);

    expect(result).toMatchObject({ outcome: 'linked', credentialsCleared: false });
    expect(await reload(user.id)).toMatchObject({
      googleId: google.googleId,
      status: UserStatus.ACTIVE,
      password: PASSWORD_HASH,
      phone: user.phone,
      tokensValidAfter: null,
    });
    expect(await liveSessions(user.id)).toBe(1);
  });

  it.each([
    ['a suspended account', { status: UserStatus.SUSPENDED }, 'not_active'],
    ['a deactivated account', { status: UserStatus.INACTIVE }, 'not_active'],
    [
      'a suspended account that never verified its email',
      { status: UserStatus.SUSPENDED, emailVerified: false },
      'not_active',
    ],
    ['a deleted account', { deletedAt: new Date() }, 'not_found'],
    [
      'an account linked to another Google account',
      { googleId: `g-other-${run}` },
      'other_google_account',
    ],
  ])('refuses %s and changes nothing', async (_case, data, outcome) => {
    const { user, google } = await makeUser(data);

    await expect(users.linkGoogleAccount(user.id, google)).resolves.toEqual({ outcome });

    expect(await reload(user.id)).toEqual(user);
    expect(await liveSessions(user.id)).toBe(1);
  });

  it('sees a suspension that commits while it waits for the row', async () => {
    const { user, google } = await makeUser(UNVERIFIED);
    const holder = holdUserRow(user.id, (tx) =>
      tx.user.update({ where: { id: user.id }, data: { status: UserStatus.SUSPENDED } }),
    );
    await holder.ready;

    const link = users.linkGoogleAccount(user.id, google);
    await untilBlocked(1);
    holder.release();
    await holder.done;

    await expect(link).resolves.toEqual({ outcome: 'not_active' });
    expect(await reload(user.id)).toMatchObject({ status: UserStatus.SUSPENDED, googleId: null });
  });

  it('refuses a password login with the old password that queued behind it', async () => {
    const { user, google } = await makeUser(UNVERIFIED);
    const holder = holdUserRow(user.id);
    await holder.ready;

    const link = users.linkGoogleAccount(user.id, google);
    await untilBlocked(1);
    const login = sessions.createForLogin(
      { userId: user.id, tokenHash: `${run}-${randomUUID()}`, expiresAt: inAnHour() },
      PASSWORD_HASH,
    );
    await untilBlocked(2);
    holder.release();
    await holder.done;

    await expect(link).resolves.toMatchObject({ outcome: 'linked' });
    await expect(login).resolves.toBe('credentials_changed');
    expect(await liveSessions(user.id)).toBe(0);
  });

  it('a second callback for the same Google account does not end the session the first one created', async () => {
    const { user, google } = await makeUser(UNVERIFIED);

    const first = await users.linkGoogleAccount(user.id, google);
    await addSession(user.id);
    const second = await users.linkGoogleAccount(user.id, google);

    expect(first).toMatchObject({ outcome: 'linked', credentialsCleared: true });
    expect(second).toMatchObject({ outcome: 'already_linked', user: { id: user.id } });
    expect(await liveSessions(user.id)).toBe(1);
  });

  it('clears the credentials exactly once under concurrent callbacks', async () => {
    const { user, google } = await makeUser(UNVERIFIED);

    const results = await Promise.all(
      Array.from({ length: 4 }, () => users.linkGoogleAccount(user.id, google)),
    );

    expect(results.map((r) => r.outcome).sort()).toEqual([
      'already_linked',
      'already_linked',
      'already_linked',
      'linked',
    ]);
  });
});
