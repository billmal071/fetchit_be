/**
 * Real-Postgres checks for the triggers in
 * prisma/migrations/20261222120000_guard_handyman_verified: the guard on the
 * move to VERIFIED, the two handyman_documents triggers that make a
 * document review from ANY writer (here: a bare UPDATE, which is all an older
 * API worker issues) take the per-profile lock, respect a VERIFIED profile and
 * advance the profile version, the one that makes a document INSERT or
 * DELETE take that lock and refuses it on a VERIFIED profile, and the one that
 * does the same for an UPDATE of a document's type or profile. The first block
 * applies the migration file again to the already-migrated database, so every
 * later test also runs against the replayed definitions.
 *
 * They insert and delete rows, so they run only when a THROWAWAY database
 * with the migrations applied is configured; otherwise they are skipped.
 * INTEGRATION_TEST_DATABASE_URL is preferred; SHOPPING_TEST_DATABASE_URL (the
 * name CI already exports for the shopping integration suite) also works.
 *
 *   INTEGRATION_TEST_DATABASE_URL=postgresql://user@localhost:5432/scratch npx jest handyman-verification-guards.integration
 */
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { promisify } from 'util';
import {
  DocumentStatus,
  DocumentType,
  Prisma,
  PrismaClient,
  UserStatus,
  VerificationStatus,
} from '@prisma/client';
import { PrismaService } from './prisma.service';
import { HandymanProfileRepository } from './repositories/handyman-profile.repository';

const url = process.env.INTEGRATION_TEST_DATABASE_URL ?? process.env.SHOPPING_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('handyman verification guards (real Postgres)', () => {
  jest.setTimeout(60_000);

  const db = new PrismaClient({ datasourceUrl: url });
  const prisma = db as unknown as PrismaService;
  // The application's per-profile lock, run on this plain client.
  const withProfileLock = PrismaService.prototype.withProfileLock.bind(
    prisma,
  ) as PrismaService['withProfileLock'];
  const profiles = new HandymanProfileRepository(prisma);
  const run = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  let seq = 0;

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  const makeUser = async (): Promise<string> => {
    const tag = `kyc-${run}-${seq++}`;
    const user = await db.user.create({
      data: {
        username: tag,
        email: `${tag}@example.test`,
        password: '$2b$10$not-a-real-hash',
        status: UserStatus.ACTIVE,
        emailVerified: true,
      },
    });
    userIds.push(user.id);
    return user.id;
  };

  /** A profile with one GOVERNMENT_ID and one SELFIE in the given document status. */
  const makeProfile = async (
    verificationStatus: VerificationStatus,
    documentStatus: DocumentStatus,
    submittedAt: Date | null = new Date(Date.now() - 3_600_000),
  ): Promise<{ profileId: string; idDoc: string; selfieDoc: string; updatedAt: Date }> => {
    // A VERIFIED profile accepts no new documents, so it is created under
    // review and moved to VERIFIED below (its documents must be APPROVED).
    const verified = verificationStatus === VerificationStatus.VERIFIED;
    const updatedAt = new Date(Date.now() - 60_000);
    const profile = await db.handymanProfile.create({
      data: {
        userId: await makeUser(),
        verificationStatus: verified ? VerificationStatus.DOCUMENTS_SUBMITTED : verificationStatus,
        submittedAt,
        updatedAt,
        documents: {
          create: [DocumentType.GOVERNMENT_ID, DocumentType.SELFIE].map((type) => ({
            type,
            status: documentStatus,
            fileKey: `test/${run}/${type}`,
            fileName: `${type}.jpg`,
          })),
        },
      },
      include: { documents: true },
    });
    if (verified) {
      await db.handymanProfile.update({
        where: { id: profile.id },
        data: { verificationStatus: VerificationStatus.VERIFIED, updatedAt },
      });
    }
    const byType = (type: DocumentType): string =>
      profile.documents.find((d) => d.type === type)!.id;
    return {
      profileId: profile.id,
      idDoc: byType(DocumentType.GOVERNMENT_ID),
      selfieDoc: byType(DocumentType.SELFIE),
      updatedAt: profile.updatedAt,
    };
  };

  /** What an older worker's document review issues: one bare UPDATE, no lock. */
  const legacyReview = (
    docId: string,
    status: DocumentStatus,
    reviewedById?: string,
    client: Prisma.TransactionClient = db,
  ): Promise<unknown> =>
    client.handymanDocument.update({
      where: { id: docId },
      data: {
        status,
        rejectionReason: status === DocumentStatus.REJECTED ? 'Unreadable' : null,
        reviewedById,
        reviewedAt: new Date(),
      },
    });

  const backendPid = async (client: Prisma.TransactionClient): Promise<number> => {
    const rows = await client.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    return rows[0].pid;
  };

  /**
   * Resolves once the `waiter` backend is in a lock wait that the `holder`
   * backend is blocking (pg_blocking_pids); throws if that never happens.
   */
  const untilBlockedBy = async (waiter: number, holder: number): Promise<void> => {
    for (let i = 0; i < 200; i++) {
      const rows = await db.$queryRaw<Array<{ blockers: number[] }>>`
        SELECT pg_blocking_pids(a.pid) AS blockers FROM pg_stat_activity a
        WHERE a.pid = CAST(${String(waiter)}::text AS integer) AND a.wait_event_type = 'Lock'`;
      if (rows[0]?.blockers.includes(holder)) return;
      await sleep(25);
    }
    throw new Error(`backend ${waiter} never waited on a lock held by backend ${holder}`);
  };

  const loadProfile = (profileId: string) =>
    db.handymanProfile.findUniqueOrThrow({ where: { id: profileId } });

  afterAll(async () => {
    // Profiles and documents go with their user (ON DELETE CASCADE).
    await db.user.deleteMany({ where: { id: { in: userIds } } });
    await db.$disconnect();
  });

  describe('applying the migration again (replay after an interrupted run)', () => {
    const migrationFile = join(
      __dirname,
      '../../prisma/migrations/20261222120000_guard_handyman_verified/migration.sql',
    );
    const triggerNames = [
      'handyman_documents_bump_profile_version',
      'handyman_documents_guard_identity',
      'handyman_documents_guard_membership',
      'handyman_documents_guard_review',
      'handyman_profiles_guard_verified',
    ];
    const installedTriggers = async (): Promise<string[]> => {
      const rows = await db.$queryRaw<Array<{ tgname: string }>>`
        SELECT t.tgname::text AS tgname FROM pg_trigger t
        WHERE NOT t.tgisinternal AND t.tgname::text = ANY(${triggerNames})
        ORDER BY t.tgname`;
      return rows.map((r) => r.tgname);
    };

    /**
     * The file's statements, one by one: comment lines dropped, then split at
     * each ";" that is outside a dollar-quoted body ($$ ... $$, $do$ ... $do$).
     */
    const statements = (): string[] => {
      const sql = readFileSync(migrationFile, 'utf8')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('--'))
        .join('\n');
      const out: string[] = [];
      let current = '';
      let quote: string | null = null;
      for (const part of sql.split(/(\$[a-z_]*\$|;)/)) {
        if (part === ';' && quote === null) {
          if (current.trim()) out.push(current.trim());
          current = '';
          continue;
        }
        if (/^\$[a-z_]*\$$/.test(part)) {
          if (quote === null) quote = part;
          else if (quote === part) quote = null;
        }
        current += part;
      }
      if (current.trim()) out.push(current.trim());
      return out;
    };

    it('succeeds through the Prisma engine and leaves each trigger installed once', async () => {
      expect(await installedTriggers()).toEqual(triggerNames);

      // The path `migrate deploy` uses for a migration file: the whole script
      // sent as a single command. A plain CREATE TRIGGER would fail here with
      // "trigger ... already exists".
      await promisify(execFile)(
        process.execPath,
        [
          join(__dirname, '../../node_modules/prisma/build/index.js'),
          'db',
          'execute',
          '--file',
          migrationFile,
          '--url',
          url!,
        ],
        { cwd: join(__dirname, '../..') },
      );

      expect(await installedTriggers()).toEqual(triggerNames);
    });

    it('replays without an ACCESS EXCLUSIVE lock and with every trigger present throughout', async () => {
      const all = statements();
      // Five functions, four row triggers, the DO block, SET and RESET.
      expect(all).toHaveLength(12);
      expect(all.some((sql) => /^DROP\b/i.test(sql))).toBe(false);

      const modes = await db.$transaction(
        async (tx) => {
          for (const sql of all) {
            await tx.$executeRawUnsafe(sql);
            const present = await tx.$queryRaw<Array<{ n: number }>>`
              SELECT count(*)::int AS n FROM pg_trigger t
              WHERE NOT t.tgisinternal AND t.tgname::text = ANY(${triggerNames})`;
            expect(present[0].n).toBe(triggerNames.length);
          }
          return tx.$queryRaw<Array<{ relname: string; mode: string }>>`
            SELECT c.relname::text AS relname, l.mode FROM pg_locks l
            JOIN pg_class c ON c.oid = l.relation
            WHERE l.pid = pg_backend_pid() AND l.granted
              AND c.relname IN ('handyman_profiles', 'handyman_documents')`;
        },
        { timeout: 30_000 },
      );

      // The DDL lock a first run takes (blocks writes, not reads), and
      // nothing stronger on either table.
      for (const table of ['handyman_profiles', 'handyman_documents']) {
        const held = modes.filter((m) => m.relname === table).map((m) => m.mode);
        expect(held).toContain('ShareRowExclusiveLock');
        expect(held).not.toContain('AccessExclusiveLock');
      }
      expect(await installedTriggers()).toEqual(triggerNames);
    });
  });

  describe('move to VERIFIED', () => {
    it('is refused while a required document is not approved', async () => {
      const { profileId } = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.PENDING,
      );

      await expect(
        db.handymanProfile.update({
          where: { id: profileId },
          data: { verificationStatus: VerificationStatus.VERIFIED },
        }),
      ).rejects.toThrow(/cannot be VERIFIED/);
      expect((await loadProfile(profileId)).verificationStatus).toBe(
        VerificationStatus.DOCUMENTS_SUBMITTED,
      );
    });

    it('is allowed once the government ID and selfie are approved and nothing is pending', async () => {
      const { profileId } = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.APPROVED,
      );

      await db.handymanProfile.update({
        where: { id: profileId },
        data: { verificationStatus: VerificationStatus.VERIFIED },
      });
      expect((await loadProfile(profileId)).verificationStatus).toBe(VerificationStatus.VERIFIED);
    });

    it('is allowed in an explicit READ COMMITTED transaction under the profile lock', async () => {
      const { profileId } = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.APPROVED,
      );

      await db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM handyman_profiles WHERE id = ${profileId} FOR NO KEY UPDATE`;
          await tx.handymanProfile.update({
            where: { id: profileId },
            data: { verificationStatus: VerificationStatus.VERIFIED },
          });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
      );
      expect((await loadProfile(profileId)).verificationStatus).toBe(VerificationStatus.VERIFIED);
    });

    it('is allowed through the application lock helper, which runs at the default level', async () => {
      const { profileId } = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.APPROVED,
      );

      const level = await withProfileLock(profileId, async (tx) => {
        const rows = await tx.$queryRaw<Array<{ level: string }>>`
          SELECT current_setting('transaction_isolation') AS level`;
        await tx.handymanProfile.update({
          where: { id: profileId },
          data: { verificationStatus: VerificationStatus.VERIFIED },
        });
        return rows[0].level;
      });

      expect(level).toBe('read committed');
      expect((await loadProfile(profileId)).verificationStatus).toBe(VerificationStatus.VERIFIED);
    });

    // In these levels the trigger's document count reads the transaction's
    // first snapshot, and a removal that committed after it only locked the
    // profile row, so nothing else would stop the approval.
    it.each([
      ['REPEATABLE READ', Prisma.TransactionIsolationLevel.RepeatableRead],
      ['SERIALIZABLE', Prisma.TransactionIsolationLevel.Serializable],
    ])(
      'is refused in a %s transaction whose snapshot still shows a document removed since',
      async (name, isolationLevel) => {
        const { profileId, idDoc } = await makeProfile(
          VerificationStatus.DOCUMENTS_SUBMITTED,
          DocumentStatus.APPROVED,
        );
        const approvedTypes = (client: Prisma.TransactionClient): Promise<number> =>
          client.handymanDocument.count({
            where: { handymanProfileId: profileId, status: DocumentStatus.APPROVED },
          });
        let staleCount = -1;

        await expect(
          db.$transaction(
            async (tx) => {
              // The first query fixes the snapshot: both documents approved.
              expect(await approvedTypes(tx)).toBe(2);

              // Another session removes the approved government ID and commits.
              await db.handymanDocument.delete({ where: { id: idDoc } });
              expect(await approvedTypes(db)).toBe(1);

              // The approver still sees it, and so would the trigger's count.
              staleCount = await approvedTypes(tx);
              await tx.$queryRaw`SELECT id FROM handyman_profiles WHERE id = ${profileId} FOR NO KEY UPDATE`;
              await tx.handymanProfile.update({
                where: { id: profileId },
                data: { verificationStatus: VerificationStatus.VERIFIED },
              });
            },
            { isolationLevel },
          ),
        ).rejects.toThrow(new RegExp(`cannot be VERIFIED in a ${name} transaction`));

        expect(staleCount).toBe(2);
        expect((await loadProfile(profileId)).verificationStatus).toBe(
          VerificationStatus.DOCUMENTS_SUBMITTED,
        );
      },
    );

    it('is refused in a REPEATABLE READ transaction even when the evidence is complete', async () => {
      const { profileId } = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.APPROVED,
      );

      await expect(
        db.$transaction(
          (tx) =>
            tx.handymanProfile.update({
              where: { id: profileId },
              data: { verificationStatus: VerificationStatus.VERIFIED },
            }),
          { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
        ),
      ).rejects.toThrow(/needs READ COMMITTED/);
      expect((await loadProfile(profileId)).verificationStatus).toBe(
        VerificationStatus.DOCUMENTS_SUBMITTED,
      );
    });
  });

  describe('a document review that does not manage the profile version (older worker)', () => {
    it('advances the profile version, so a token read before it is stale', async () => {
      const { profileId, idDoc, updatedAt } = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.PENDING,
      );
      const before = await loadProfile(profileId);

      await legacyReview(idDoc, DocumentStatus.APPROVED);

      const after = await loadProfile(profileId);
      expect(after.updatedAt.getTime()).toBeGreaterThan(updatedAt.getTime());
      // Written as UTC whatever the database's timezone setting is.
      expect(Math.abs(after.updatedAt.getTime() - Date.now())).toBeLessThan(30_000);
      // A profile that already has its submission boundary keeps it.
      expect(after.submittedAt).toEqual(before.submittedAt);
      // The updated worker's conditional write on the old token no longer matches.
      await expect(
        profiles.transitionVerificationStatus(
          profileId,
          [VerificationStatus.DOCUMENTS_SUBMITTED],
          VerificationStatus.REJECTED,
          undefined,
          'stale',
          updatedAt,
        ),
      ).resolves.toBe(false);
    });

    it('records the submission boundary of a profile queued before submitted_at existed', async () => {
      const { profileId, idDoc, selfieDoc, updatedAt } = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.PENDING,
        null,
      );

      await legacyReview(idDoc, DocumentStatus.APPROVED);
      const first = await loadProfile(profileId);
      expect(first.submittedAt).toEqual(updatedAt);

      // Recorded once; a later review moves the version but not the boundary.
      await legacyReview(selfieDoc, DocumentStatus.REJECTED);
      const second = await loadProfile(profileId);
      expect(second.submittedAt).toEqual(updatedAt);
      expect(second.updatedAt.getTime()).toBeGreaterThan(first.updatedAt.getTime());
    });

    it('leaves the version alone for a change that is not a review', async () => {
      const { profileId, idDoc, updatedAt } = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.PENDING,
      );

      await db.handymanDocument.update({
        where: { id: idDoc },
        data: { fileKey: `test/${run}/moved` },
      });

      expect((await loadProfile(profileId)).updatedAt).toEqual(updatedAt);
    });

    it('is not fired by deleting the admin who reviewed a document (reviewed_by_id SET NULL)', async () => {
      const adminId = await makeUser();
      const { profileId, idDoc } = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.PENDING,
      );
      await legacyReview(idDoc, DocumentStatus.APPROVED, adminId);
      const reviewed = await loadProfile(profileId);

      await db.user.delete({ where: { id: adminId } });

      const doc = await db.handymanDocument.findUniqueOrThrow({ where: { id: idDoc } });
      expect(doc.reviewedById).toBeNull();
      expect(doc.status).toBe(DocumentStatus.APPROVED);
      expect((await loadProfile(profileId)).updatedAt).toEqual(reviewed.updatedAt);
    });
  });

  describe('a document review that manages the profile version itself (current application)', () => {
    it('commits exactly the version it wrote and returned', async () => {
      const { profileId, idDoc, updatedAt } = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.PENDING,
      );

      const token = await withProfileLock(profileId, async (tx) => {
        await tx.handymanDocument.update({
          where: { id: idDoc },
          data: { status: DocumentStatus.APPROVED, reviewedAt: new Date() },
        });
        return (await profiles.bumpVersion(profileId, updatedAt, tx)).updatedAt;
      });

      expect((await loadProfile(profileId)).updatedAt).toEqual(token);
    });

    it('can still move the profile on the version it read before the document update', async () => {
      const { profileId, idDoc, updatedAt } = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.PENDING,
      );

      const moved = await withProfileLock(profileId, async (tx) => {
        await tx.handymanDocument.update({
          where: { id: idDoc },
          data: {
            status: DocumentStatus.REJECTED,
            rejectionReason: 'Unreadable',
            reviewedAt: new Date(),
          },
        });
        return profiles.transitionVerificationStatus(
          profileId,
          [VerificationStatus.DOCUMENTS_SUBMITTED],
          VerificationStatus.REJECTED,
          undefined,
          'Unreadable',
          updatedAt,
          tx,
        );
      });

      expect(moved).toBe(true);
      expect((await loadProfile(profileId)).verificationStatus).toBe(VerificationStatus.REJECTED);
    });
  });

  describe('once the profile is VERIFIED', () => {
    it('refuses a document status change and keeps the evidence', async () => {
      const { profileId, idDoc } = await makeProfile(
        VerificationStatus.VERIFIED,
        DocumentStatus.APPROVED,
      );
      const before = await loadProfile(profileId);

      await expect(legacyReview(idDoc, DocumentStatus.REJECTED)).rejects.toThrow(
        /cannot change status/,
      );

      const doc = await db.handymanDocument.findUniqueOrThrow({ where: { id: idDoc } });
      expect(doc.status).toBe(DocumentStatus.APPROVED);
      expect(doc.rejectionReason).toBeNull();
      // The refused statement rolled back whole: no version bump either.
      expect((await loadProfile(profileId)).updatedAt).toEqual(before.updatedAt);
    });

    it('makes an unlocked review wait for an approval in flight, then refuses it', async () => {
      const { profileId, idDoc } = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.APPROVED,
      );

      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let locked!: (pid: number) => void;
      const lockHeld = new Promise<number>((resolve) => (locked = resolve));

      // The approval: holds the per-profile lock, has read the documents as
      // approved, and commits VERIFIED when released.
      const approval = withProfileLock(profileId, async (tx) => {
        locked(await backendPid(tx));
        await gate;
        return profiles.transitionVerificationStatus(
          profileId,
          [VerificationStatus.DOCUMENTS_SUBMITTED],
          VerificationStatus.VERIFIED,
          undefined,
          null,
          undefined,
          tx,
        );
      });
      let review: Promise<string | Error> | undefined;
      try {
        const approvalPid = await lockHeld;

        // An older worker rejects the only approved government ID meanwhile.
        // Its bare UPDATE is run in an explicit transaction here (the same
        // thing to Postgres) so the test can tell WHERE it waits: inside the
        // UPDATE, on the row lock handyman_documents_guard_review takes, or
        // only afterwards at COMMIT, in the deferred version bump, which also
        // waits for the approval but lets the document change through first.
        let started!: (pid: number) => void;
        const reviewStarted = new Promise<number>((resolve) => (started = resolve));
        let updateReturned = false;
        review = db
          .$transaction(
            async (tx) => {
              started(await backendPid(tx));
              await legacyReview(idDoc, DocumentStatus.REJECTED, undefined, tx);
              updateReturned = true;
            },
            { timeout: 30_000 },
          )
          .then(
            () => 'committed',
            (error: Error) => error,
          );
        const reviewPid = await Promise.race([
          reviewStarted,
          // The review never got as far as reporting its backend.
          review.then((outcome) =>
            Promise.reject(new Error(`review ended early: ${String(outcome)}`)),
          ),
        ]);

        await untilBlockedBy(reviewPid, approvalPid);
        // Blocked by the approval with its UPDATE still running: the wait is
        // the BEFORE trigger's lock. Without that lock the UPDATE returns and
        // the review is found waiting at COMMIT instead, which fails here.
        expect(updateReturned).toBe(false);

        release();
        await expect(approval).resolves.toBe(true);

        const outcome = await review;
        expect(outcome).toBeInstanceOf(Error);
        expect((outcome as Error).message).toMatch(/cannot change status/);
        expect(updateReturned).toBe(false);
        const doc = await db.handymanDocument.findUniqueOrThrow({ where: { id: idDoc } });
        expect(doc.status).toBe(DocumentStatus.APPROVED);
        expect((await loadProfile(profileId)).verificationStatus).toBe(VerificationStatus.VERIFIED);
      } finally {
        // Never leave either transaction open if an assertion above failed.
        release();
        await approval.catch(() => undefined);
        await review;
      }
    });
  });

  describe('a document insert or delete (the set of documents behind an approval)', () => {
    const addDocument = (
      profileId: string,
      client: Prisma.TransactionClient = db,
    ): Promise<{ id: string }> =>
      client.handymanDocument.create({
        data: {
          handymanProfileId: profileId,
          type: DocumentType.GOVERNMENT_ID,
          fileKey: `test/${run}/extra-${seq++}`,
          fileName: 'extra.jpg',
        },
      });
    const documentCount = (profileId: string): Promise<number> =>
      db.handymanDocument.count({ where: { handymanProfileId: profileId } });

    it('refuses a new document on a VERIFIED profile', async () => {
      const { profileId } = await makeProfile(VerificationStatus.VERIFIED, DocumentStatus.APPROVED);
      const before = await loadProfile(profileId);

      await expect(addDocument(profileId)).rejects.toThrow(/cannot be added/);

      expect(await documentCount(profileId)).toBe(2);
      expect((await loadProfile(profileId)).updatedAt).toEqual(before.updatedAt);
    });

    it('refuses deleting a document of a VERIFIED profile', async () => {
      const { profileId, idDoc, selfieDoc } = await makeProfile(
        VerificationStatus.VERIFIED,
        DocumentStatus.APPROVED,
      );

      await expect(db.handymanDocument.delete({ where: { id: idDoc } })).rejects.toThrow(
        /cannot be removed/,
      );
      await expect(
        db.handymanDocument.deleteMany({ where: { id: selfieDoc, handymanProfileId: profileId } }),
      ).rejects.toThrow(/cannot be removed/);

      expect(await documentCount(profileId)).toBe(2);
    });

    it.each([
      VerificationStatus.PROFILE_COMPLETE,
      VerificationStatus.DOCUMENTS_SUBMITTED,
      VerificationStatus.REJECTED,
    ])('allows both on a %s profile', async (status) => {
      const { profileId, idDoc } = await makeProfile(status, DocumentStatus.PENDING);

      const added = await addDocument(profileId);
      expect(await documentCount(profileId)).toBe(3);

      await db.handymanDocument.delete({ where: { id: idDoc } });
      await db.handymanDocument.delete({ where: { id: added.id } });
      expect(await documentCount(profileId)).toBe(1);
    });

    it('still cascades when a VERIFIED profile is deleted', async () => {
      const { profileId } = await makeProfile(VerificationStatus.VERIFIED, DocumentStatus.APPROVED);

      await db.handymanProfile.delete({ where: { id: profileId } });

      expect(await documentCount(profileId)).toBe(0);
    });

    it('still cascades when the user of a VERIFIED profile is deleted', async () => {
      const { profileId } = await makeProfile(VerificationStatus.VERIFIED, DocumentStatus.APPROVED);
      const { userId } = await db.handymanProfile.findUniqueOrThrow({ where: { id: profileId } });

      await db.user.delete({ where: { id: userId } });

      expect(await db.handymanProfile.findUnique({ where: { id: profileId } })).toBeNull();
      expect(await documentCount(profileId)).toBe(0);
    });

    it.each([
      ['insert', /cannot be added/],
      ['delete', /cannot be removed/],
    ] as const)(
      'makes an unlocked %s wait for an approval in flight, then refuses it',
      async (kind, refusal) => {
        const { profileId, idDoc } = await makeProfile(
          VerificationStatus.DOCUMENTS_SUBMITTED,
          DocumentStatus.APPROVED,
        );

        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let locked!: (pid: number) => void;
        const lockHeld = new Promise<number>((resolve) => (locked = resolve));

        // The approval: holds the per-profile lock, has counted the documents
        // (two, both approved), and commits VERIFIED when released.
        const approval = withProfileLock(profileId, async (tx) => {
          locked(await backendPid(tx));
          await gate;
          return profiles.transitionVerificationStatus(
            profileId,
            [VerificationStatus.DOCUMENTS_SUBMITTED],
            VerificationStatus.VERIFIED,
            undefined,
            null,
            undefined,
            tx,
          );
        });
        let change: Promise<string | Error> | undefined;
        try {
          const approvalPid = await lockHeld;

          // An older worker adds a (PENDING) document, or deletes the approved
          // government ID, meanwhile. Without the trigger neither statement
          // waits for the approval: a DELETE touches only the document row,
          // and an INSERT's foreign key check takes a key-share lock on the
          // profile row, which does not conflict with the approval's lock.
          let started!: (pid: number) => void;
          const changeStarted = new Promise<number>((resolve) => (started = resolve));
          let statementReturned = false;
          change = db
            .$transaction(
              async (tx) => {
                started(await backendPid(tx));
                if (kind === 'insert') {
                  await addDocument(profileId, tx);
                } else {
                  await tx.handymanDocument.delete({ where: { id: idDoc } });
                }
                statementReturned = true;
              },
              { timeout: 30_000 },
            )
            .then(
              () => 'committed',
              (error: Error) => error,
            );
          const changePid = await Promise.race([
            changeStarted,
            change.then((outcome) =>
              Promise.reject(new Error(`${kind} ended early: ${String(outcome)}`)),
            ),
          ]);

          await untilBlockedBy(changePid, approvalPid);
          expect(statementReturned).toBe(false);

          release();
          await expect(approval).resolves.toBe(true);

          const outcome = await change;
          expect(outcome).toBeInstanceOf(Error);
          expect((outcome as Error).message).toMatch(refusal);
          expect(statementReturned).toBe(false);
          // The approval's evidence is exactly what it counted.
          const documents = await db.handymanDocument.findMany({
            where: { handymanProfileId: profileId },
          });
          expect(documents.map((d) => d.status)).toEqual([
            DocumentStatus.APPROVED,
            DocumentStatus.APPROVED,
          ]);
          expect((await loadProfile(profileId)).verificationStatus).toBe(
            VerificationStatus.VERIFIED,
          );
        } finally {
          // Never leave either transaction open if an assertion above failed.
          release();
          await approval.catch(() => undefined);
          await change;
        }
      },
    );
  });

  describe("an update of a document's type or profile (what the approval rule counts)", () => {
    const loadDocument = (docId: string) =>
      db.handymanDocument.findUniqueOrThrow({ where: { id: docId } });
    const retype = (docId: string, type: DocumentType): Promise<unknown> =>
      db.handymanDocument.update({ where: { id: docId }, data: { type } });
    const repoint = (docId: string, profileId: string): Promise<unknown> =>
      db.handymanDocument.update({
        where: { id: docId },
        data: { handymanProfileId: profileId },
      });

    it('refuses changing the type of a document of a VERIFIED profile', async () => {
      const { profileId, idDoc } = await makeProfile(
        VerificationStatus.VERIFIED,
        DocumentStatus.APPROVED,
      );
      const before = await loadProfile(profileId);

      await expect(retype(idDoc, DocumentType.PROOF_OF_ADDRESS)).rejects.toThrow(
        /cannot change type or profile/,
      );

      expect((await loadDocument(idDoc)).type).toBe(DocumentType.GOVERNMENT_ID);
      expect((await loadProfile(profileId)).updatedAt).toEqual(before.updatedAt);
    });

    it('refuses moving a document away from a VERIFIED profile', async () => {
      const source = await makeProfile(VerificationStatus.VERIFIED, DocumentStatus.APPROVED);
      const target = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.PENDING,
      );

      await expect(repoint(source.idDoc, target.profileId)).rejects.toThrow(
        /cannot change type or profile/,
      );

      expect((await loadDocument(source.idDoc)).handymanProfileId).toBe(source.profileId);
    });

    it('refuses moving a document onto a VERIFIED profile', async () => {
      const source = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.PENDING,
      );
      const target = await makeProfile(VerificationStatus.VERIFIED, DocumentStatus.APPROVED);

      await expect(repoint(source.idDoc, target.profileId)).rejects.toThrow(
        /cannot change type or profile/,
      );

      expect((await loadDocument(source.idDoc)).handymanProfileId).toBe(source.profileId);
    });

    it('allows both while neither profile is VERIFIED', async () => {
      const source = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.PENDING,
      );
      const target = await makeProfile(VerificationStatus.REJECTED, DocumentStatus.PENDING);

      await retype(source.idDoc, DocumentType.PROOF_OF_ADDRESS);
      await repoint(source.idDoc, target.profileId);

      const doc = await loadDocument(source.idDoc);
      expect(doc.type).toBe(DocumentType.PROOF_OF_ADDRESS);
      expect(doc.handymanProfileId).toBe(target.profileId);
    });

    it('still allows a storage-field update on a document of a VERIFIED profile', async () => {
      const { profileId, idDoc } = await makeProfile(
        VerificationStatus.VERIFIED,
        DocumentStatus.APPROVED,
      );
      const before = await loadProfile(profileId);

      await db.handymanDocument.update({
        where: { id: idDoc },
        data: { fileKey: `test/${run}/rehomed`, fileName: 'rehomed.jpg' },
      });
      // Writing the same type and profile back is not a change either.
      await db.$executeRaw`
        UPDATE handyman_documents
        SET type = type, handyman_profile_id = handyman_profile_id, file_name = 'rehomed-2.jpg'
        WHERE id = ${idDoc}`;

      const doc = await loadDocument(idDoc);
      expect(doc.fileKey).toBe(`test/${run}/rehomed`);
      expect(doc.fileName).toBe('rehomed-2.jpg');
      expect(doc.status).toBe(DocumentStatus.APPROVED);
      expect((await loadProfile(profileId)).updatedAt).toEqual(before.updatedAt);
    });

    it('makes an unlocked re-point wait for an approval in flight, then refuses it', async () => {
      const source = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.APPROVED,
      );
      const target = await makeProfile(
        VerificationStatus.DOCUMENTS_SUBMITTED,
        DocumentStatus.PENDING,
      );

      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let locked!: (pid: number) => void;
      const lockHeld = new Promise<number>((resolve) => (locked = resolve));

      const approval = withProfileLock(source.profileId, async (tx) => {
        locked(await backendPid(tx));
        await gate;
        return profiles.transitionVerificationStatus(
          source.profileId,
          [VerificationStatus.DOCUMENTS_SUBMITTED],
          VerificationStatus.VERIFIED,
          undefined,
          null,
          undefined,
          tx,
        );
      });
      let change: Promise<string | Error> | undefined;
      try {
        const approvalPid = await lockHeld;

        let started!: (pid: number) => void;
        const changeStarted = new Promise<number>((resolve) => (started = resolve));
        let statementReturned = false;
        change = db
          .$transaction(
            async (tx) => {
              started(await backendPid(tx));
              await tx.handymanDocument.update({
                where: { id: source.idDoc },
                data: { handymanProfileId: target.profileId },
              });
              statementReturned = true;
            },
            { timeout: 30_000 },
          )
          .then(
            () => 'committed',
            (error: Error) => error,
          );
        const changePid = await Promise.race([
          changeStarted,
          change.then((outcome) =>
            Promise.reject(new Error(`re-point ended early: ${String(outcome)}`)),
          ),
        ]);

        await untilBlockedBy(changePid, approvalPid);
        expect(statementReturned).toBe(false);

        release();
        await expect(approval).resolves.toBe(true);

        const outcome = await change;
        expect(outcome).toBeInstanceOf(Error);
        expect((outcome as Error).message).toMatch(/cannot change type or profile/);
        expect((await loadDocument(source.idDoc)).handymanProfileId).toBe(source.profileId);
        expect((await loadProfile(source.profileId)).verificationStatus).toBe(
          VerificationStatus.VERIFIED,
        );
      } finally {
        release();
        await approval.catch(() => undefined);
        await change;
      }
    });
  });
});
