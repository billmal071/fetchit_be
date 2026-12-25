/**
 * Real-Postgres checks for the triggers in
 * prisma/migrations/20261222120000_guard_handyman_verified: the guard on the
 * move to VERIFIED, and the two handyman_documents triggers that make a
 * document review from ANY writer (here: a bare UPDATE, which is all an older
 * API worker issues) take the per-profile lock, respect a VERIFIED profile and
 * advance the profile version.
 *
 * They insert and delete rows, so they run only when a THROWAWAY database
 * with the migrations applied is configured; otherwise they are skipped.
 * INTEGRATION_TEST_DATABASE_URL is preferred; SHOPPING_TEST_DATABASE_URL (the
 * name CI already exports for the shopping integration suite) also works.
 *
 *   INTEGRATION_TEST_DATABASE_URL=postgresql://user@localhost:5432/scratch npx jest handyman-verification-guards.integration
 */
import { randomUUID } from 'crypto';
import {
  DocumentStatus,
  DocumentType,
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
    // Created in its final state: the triggers only fire on UPDATE.
    const profile = await db.handymanProfile.create({
      data: {
        userId: await makeUser(),
        verificationStatus,
        submittedAt,
        updatedAt: new Date(Date.now() - 60_000),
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
  ): Promise<unknown> =>
    db.handymanDocument.update({
      where: { id: docId },
      data: {
        status,
        rejectionReason: status === DocumentStatus.REJECTED ? 'Unreadable' : null,
        reviewedById,
        reviewedAt: new Date(),
      },
    });

  const loadProfile = (profileId: string) =>
    db.handymanProfile.findUniqueOrThrow({ where: { id: profileId } });

  afterAll(async () => {
    // Profiles and documents go with their user (ON DELETE CASCADE).
    await db.user.deleteMany({ where: { id: { in: userIds } } });
    await db.$disconnect();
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
      let locked!: () => void;
      const lockHeld = new Promise<void>((resolve) => (locked = resolve));

      // The approval: holds the per-profile lock, has read the documents as
      // approved, and commits VERIFIED when released.
      const approval = withProfileLock(profileId, async (tx) => {
        locked();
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
      await lockHeld;

      // An older worker rejects the only approved government ID meanwhile.
      let settled = false;
      const review = legacyReview(idDoc, DocumentStatus.REJECTED).then(
        () => 'committed',
        (error: Error) => error,
      );
      void review.then(() => (settled = true));

      await sleep(500);
      expect(settled).toBe(false);

      release();
      await expect(approval).resolves.toBe(true);

      const outcome = await review;
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toMatch(/cannot change status/);
      const doc = await db.handymanDocument.findUniqueOrThrow({ where: { id: idDoc } });
      expect(doc.status).toBe(DocumentStatus.APPROVED);
      expect((await loadProfile(profileId)).verificationStatus).toBe(VerificationStatus.VERIFIED);
    });
  });
});
