import {
  mkdtempSync,
  mkdirSync,
  promises as fsPromises,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import {
  createPrismaAvatarRows,
  IAvatarPrisma,
  IAvatarRow,
  IAvatarRows,
  IMigrationOptions,
  IMigrationResult,
  IMigrationTarget,
  listLocalKeys,
  migrateLocalStorage,
} from './migrate-local-storage';
import type { IStorageUploadInput, IStoredObject } from '@/storage/interfaces';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const PDF = Buffer.from('%PDF-1.4\n%fake\n');

const PUBLIC = 'fetchit-public';
const PRIVATE = 'staging';

describe('migrateLocalStorage', () => {
  let root: string;

  const put = (key: string, body: Buffer): void => {
    mkdirSync(dirname(join(root, key)), { recursive: true });
    writeFileSync(join(root, key), body);
  };

  /** In-memory buckets routed by first segment, like the real provider. */
  const makeTarget = (
    buckets: Map<string, Map<string, Buffer>>,
  ): IMigrationTarget & { uploads: IStorageUploadInput[] } => {
    const uploads: IStorageUploadInput[] = [];
    const bucketFor = (key: string): string =>
      ['avatars', 'receipts'].includes(key.split('/')[0]) ? PUBLIC : PRIVATE;
    return {
      uploads,
      bucketFor,
      getUrl: (key) => `https://neon.example/${bucketFor(key)}/${key}`,
      delete: async (key): Promise<void> => {
        buckets.get(bucketFor(key))?.delete(key);
      },
      upload: async (input): Promise<IStoredObject> => {
        uploads.push(input);
        const bucket = bucketFor(input.key);
        if (!buckets.has(bucket)) buckets.set(bucket, new Map());
        buckets.get(bucket)!.set(input.key, input.body);
        return {
          key: input.key,
          url: `https://neon.example/${bucket}/${input.key}`,
          size: input.body.length,
          contentType: input.contentType,
        };
      },
    };
  };

  /**
   * users.avatar rows, in memory. `find` matches the way Prisma's `endsWith`
   * does on Postgres - a LIKE, where `_` is any one character and `%` any run -
   * so the tests see the same over-matching the real query produces.
   */
  const makeAvatars = (rows: Array<string | null>): IAvatarRows & { rows: typeof rows } => {
    const likeSuffix = (suffix: string): RegExp =>
      new RegExp(
        `${suffix
          .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          .replace(/_/g, '.')
          .replace(/%/g, '.*')}$`,
      );
    return {
      rows,
      find: async (suffix): Promise<IAvatarRow[]> =>
        rows.flatMap((avatar, index) =>
          avatar !== null && likeSuffix(suffix).test(avatar) ? [{ id: `${index}`, avatar }] : [],
        ),
      // Compare-and-set, like the real update: only rows still holding the
      // value `find` returned change.
      update: async (targets, url): Promise<number> => {
        let changed = 0;
        for (const target of targets) {
          const index = Number(target.id);
          if (rows[index] === target.avatar) {
            rows[index] = url;
            changed += 1;
          }
        }
        return changed;
      },
    };
  };

  type Buckets = Map<string, Map<string, Buffer>>;
  interface IRun {
    target: ReturnType<typeof makeTarget>;
    avatars: IAvatarRows;
    buckets: Buckets;
    result: Promise<IMigrationResult>;
  }

  const run = (overrides: Partial<IMigrationOptions> & { buckets?: Buckets } = {}): IRun => {
    const buckets = overrides.buckets ?? new Map<string, Map<string, Buffer>>();
    const target = (overrides.target as ReturnType<typeof makeTarget>) ?? makeTarget(buckets);
    const avatars = overrides.avatars ?? makeAvatars([]);
    return {
      target,
      avatars,
      buckets,
      result: migrateLocalStorage({
        root,
        target,
        avatars,
        dryRun: false,
        isPubliclyReadable: (key) => target.bucketFor(key) === PUBLIC,
        headObject: async (bucket, key) => buckets.get(bucket)?.get(key)?.length ?? null,
        log: () => undefined,
        ...overrides,
      }),
    };
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'migrate-local-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('does not resurrect a deleted handyman document, but copies a referenced one', async () => {
    put('handyman-documents/p1/government_id/kept.png', PNG);
    put('handyman-documents/p1/government_id/deleted.png', PNG);
    put('avatars/a.png', PNG);
    const { result, buckets } = run({
      isDocumentReferenced: async (key) => key.endsWith('kept.png'),
    });
    const r = await result;
    expect(r.unreferenced).toEqual(['handyman-documents/p1/government_id/deleted.png']);
    expect(r.copied).toEqual(['avatars/a.png', 'handyman-documents/p1/government_id/kept.png']);
    expect(
      buckets.get(PRIVATE)?.has('handyman-documents/p1/government_id/deleted.png'),
    ).toBeFalsy();
  });

  it('removes a leftover remote object of a deleted document, but not in a dry run', async () => {
    const key = 'handyman-documents/p1/selfie/orphan.png';
    put(key, PNG);
    const seed = (): Map<string, Map<string, Buffer>> =>
      new Map([[PRIVATE, new Map([[key, PNG]])]]);

    const live = run({ isDocumentReferenced: async () => false, buckets: seed() });
    expect((await live.result).unreferenced).toEqual([key]);
    expect(live.buckets.get(PRIVATE)?.has(key)).toBe(false);

    const dry = run({ isDocumentReferenced: async () => false, dryRun: true, buckets: seed() });
    expect((await dry.result).unreferenced).toEqual([key]);
    expect(dry.buckets.get(PRIVATE)?.has(key)).toBe(true);
  });

  it('lists the remote deletions a live run would make in the dry run', async () => {
    const orphan = 'handyman-documents/p1/selfie/orphan.png';
    const localOnly = 'handyman-documents/p1/selfie/never-copied.png';
    put(orphan, PNG);
    put(localOnly, PNG);
    const buckets: Buckets = new Map([[PRIVATE, new Map([[orphan, PNG]])]]);
    const r = await run({ isDocumentReferenced: async () => false, dryRun: true, buckets }).result;
    expect(r.unreferenced).toEqual([localOnly, orphan]);
    expect(r.deleted).toEqual([orphan]);
    expect(buckets.get(PRIVATE)?.has(orphan)).toBe(true);
  });

  describe('reconciling after an interrupted run whose local file is gone', () => {
    const NOW = new Date('2026-06-01T12:00:00Z');
    const old = new Date(NOW.getTime() - 2 * 60 * 60 * 1000);
    const fresh = new Date(NOW.getTime() - 60 * 1000);
    const orphan = 'handyman-documents/p1/selfie/orphan.png';
    const kept = 'handyman-documents/p1/government_id/kept.png';
    const committing = 'handyman-documents/p2/selfie/in-flight.png';
    const seed = (): Buckets =>
      new Map([
        [
          PRIVATE,
          new Map([
            [orphan, PNG],
            [kept, PNG],
            [committing, PNG],
          ]),
        ],
      ]);
    const listing = [
      { key: orphan, lastModified: old },
      { key: kept, lastModified: old },
      { key: committing, lastModified: fresh },
    ];
    const opts = {
      isDocumentReferenced: async (key: string): Promise<boolean> => key === kept,
      listRemoteDocuments: async (): Promise<typeof listing> => listing,
      now: (): Date => NOW,
    };

    it('removes only old rowless objects, resuming from bucket state alone', async () => {
      const buckets = seed();
      const r = await run({ ...opts, buckets }).result;
      expect(r.deleted).toEqual([orphan]);
      expect([...buckets.get(PRIVATE)!.keys()]).toEqual([kept, committing]);
      // Re-running is a no-op apart from re-reporting nothing new.
      const again = await run({
        ...opts,
        buckets,
        listRemoteDocuments: async () => listing.filter((o) => o.key !== orphan),
      }).result;
      expect(again.deleted).toEqual([]);
      expect([...buckets.get(PRIVATE)!.keys()]).toEqual([kept, committing]);
    });

    it('previews the deletions in a dry run without deleting', async () => {
      const buckets = seed();
      const r = await run({ ...opts, buckets, dryRun: true }).result;
      expect(r.deleted).toEqual([orphan]);
      expect(buckets.get(PRIVATE)!.size).toBe(3);
    });

    it('deletes nothing for a key whose row lookup fails', async () => {
      const buckets = seed();
      const r = await run({
        ...opts,
        buckets,
        isDocumentReferenced: async () => {
          throw new Error('db down');
        },
      }).result;
      expect(r.deleted).toEqual([]);
      expect(r.failed.map((f) => f.key)).toEqual([orphan, kept]);
      expect(buckets.get(PRIVATE)!.size).toBe(3);
    });

    it('runs with no local tree at all', async () => {
      rmSync(root, { recursive: true, force: true });
      const buckets = seed();
      const r = await run({ ...opts, buckets }).result;
      expect(r.failed).toEqual([]);
      expect(r.deleted).toEqual([orphan]);
    });
  });

  it('reports a failed orphan delete as failed without aborting the run', async () => {
    put('handyman-documents/p1/selfie/orphan.png', PNG);
    put('avatars/a.png', PNG);
    const buckets: Buckets = new Map([
      [PRIVATE, new Map([['handyman-documents/p1/selfie/orphan.png', PNG]])],
    ]);
    const target = makeTarget(buckets);
    target.delete = async (): Promise<void> => {
      throw new Error('storage down');
    };
    const r = await run({
      buckets,
      target,
      isDocumentReferenced: async () => false,
    }).result;
    expect(r.failed).toEqual([
      { key: 'handyman-documents/p1/selfie/orphan.png', error: 'storage down' },
    ]);
    expect(r.copied).toEqual(['avatars/a.png']);
  });

  it('removes the object again when the document is deleted between lookup and upload', async () => {
    const key = 'handyman-documents/p1/selfie/raced.png';
    put(key, PNG);
    let lookups = 0;
    const { result, buckets } = run({
      // Referenced at the first lookup, deleted by the time of the re-check.
      isDocumentReferenced: async () => ++lookups === 1,
    });
    const r = await result;
    expect(r.unreferenced).toEqual([key]);
    expect(r.copied).toEqual([]);
    expect(buckets.get(PRIVATE)?.has(key)).toBeFalsy();
  });

  it('fails safe (does not copy) when the document lookup errors', async () => {
    put('handyman-documents/p1/selfie/x.png', PNG);
    const { result, buckets } = run({
      isDocumentReferenced: async () => {
        throw new Error('db down');
      },
    });
    const r = await result;
    expect(r.failed).toEqual([{ key: 'handyman-documents/p1/selfie/x.png', error: 'db down' }]);
    expect(buckets.size).toBe(0);
  });

  it('copies each key to the bucket the provider routes it to, with a sniffed content type', async () => {
    put('avatars/u1/a.png', PNG);
    put('handyman-documents/p1/government_id/d.pdf', PDF);

    const { result, buckets, target } = run();
    const outcome = await result;

    expect(outcome.copied).toEqual([
      'avatars/u1/a.png',
      'handyman-documents/p1/government_id/d.pdf',
    ]);
    expect(buckets.get(PUBLIC)?.has('avatars/u1/a.png')).toBe(true);
    expect(buckets.get(PRIVATE)?.has('handyman-documents/p1/government_id/d.pdf')).toBe(true);
    // A KYC document must never land in the public bucket.
    expect(buckets.get(PUBLIC)?.has('handyman-documents/p1/government_id/d.pdf')).toBeFalsy();
    expect(target.uploads.map((u) => u.contentType)).toEqual(['image/png', 'application/pdf']);
  });

  it('writes nothing — no uploads, no row changes — in a dry run, but reports what it would do', async () => {
    put('avatars/u1/a.png', PNG);
    const avatars = makeAvatars(['http://localhost:3000/uploads/avatars/u1/a.png']);

    const { result, target } = run({ dryRun: true, avatars });
    const outcome = await result;

    expect(target.uploads).toHaveLength(0);
    expect(avatars.rows).toEqual(['http://localhost:3000/uploads/avatars/u1/a.png']);
    expect(outcome.copied).toEqual(['avatars/u1/a.png']);
    expect(outcome.avatarRowsUpdated).toBe(1);
  });

  it('skips a key already in Neon at the same size, so a re-run is a no-op', async () => {
    put('avatars/u1/a.png', PNG);
    const buckets = new Map([[PUBLIC, new Map([['avatars/u1/a.png', PNG]])]]);

    const { result, target } = run({ buckets });
    const outcome = await result;

    expect(target.uploads).toHaveLength(0);
    expect(outcome.alreadyPresent).toEqual(['avatars/u1/a.png']);
  });

  it('leaves a key that is in Neon at a different size alone, and reports it', async () => {
    put('handyman-documents/p1/d.pdf', PDF);
    const buckets = new Map([
      [PRIVATE, new Map([['handyman-documents/p1/d.pdf', Buffer.from('x')]])],
    ]);

    const { result, target } = run({ buckets });
    const outcome = await result;

    expect(target.uploads).toHaveLength(0);
    expect(outcome.conflicts).toEqual(['handyman-documents/p1/d.pdf']);
    expect(buckets.get(PRIVATE)?.get('handyman-documents/p1/d.pdf')?.toString()).toBe('x');
  });

  it('repoints only the avatar rows that end in a migrated key', async () => {
    put('avatars/u1/a.png', PNG);
    const avatars = makeAvatars([
      'http://localhost:3000/uploads/avatars/u1/a.png',
      'https://lh3.googleusercontent.com/a/oauth-picture',
      null,
      'http://localhost:3000/uploads/avatars/u2/other.png',
    ]);

    const { result } = run({ avatars });
    const outcome = await result;

    expect(outcome.avatarRowsUpdated).toBe(1);
    expect(avatars.rows).toEqual([
      `https://neon.example/${PUBLIC}/avatars/u1/a.png`,
      'https://lh3.googleusercontent.com/a/oauth-picture',
      null,
      'http://localhost:3000/uploads/avatars/u2/other.png',
    ]);
  });

  it('repoints avatars that were already copied by an earlier run', async () => {
    put('avatars/u1/a.png', PNG);
    const buckets = new Map([[PUBLIC, new Map([['avatars/u1/a.png', PNG]])]]);
    const avatars = makeAvatars(['http://old/uploads/avatars/u1/a.png']);

    const { result } = run({ buckets, avatars });
    await result;

    expect(avatars.rows).toEqual([`https://neon.example/${PUBLIC}/avatars/u1/a.png`]);
  });

  it('does not repoint an avatar whose Neon URL would need a signature', async () => {
    put('avatars/u1/a.png', PNG);
    const avatars = makeAvatars(['http://old/uploads/avatars/u1/a.png']);

    const { result } = run({ avatars, isPubliclyReadable: () => false });
    const outcome = await result;

    expect(outcome.copied).toEqual(['avatars/u1/a.png']);
    expect(outcome.avatarsNotPublic).toEqual(['avatars/u1/a.png']);
    expect(avatars.rows).toEqual(['http://old/uploads/avatars/u1/a.png']);
  });

  it('never rewrites an avatar row for a failed copy', async () => {
    put('avatars/u1/a.png', PNG);
    const avatars = makeAvatars(['http://old/uploads/avatars/u1/a.png']);
    const target = makeTarget(new Map());
    target.upload = async (): Promise<IStoredObject> => {
      throw new Error('AccessDenied');
    };

    const { result } = run({ avatars, target });
    const outcome = await result;

    expect(outcome.failed).toEqual([{ key: 'avatars/u1/a.png', error: 'AccessDenied' }]);
    expect(avatars.rows).toEqual(['http://old/uploads/avatars/u1/a.png']);
  });

  it('records a failure and carries on with the remaining keys', async () => {
    put('avatars/u1/a.png', PNG);
    put('handyman-documents/p1/d.pdf', PDF);

    const { result } = run({
      headObject: async (_bucket, key) => {
        if (key.startsWith('avatars/')) throw new Error('503 SlowDown');
        return null;
      },
    });
    const outcome = await result;

    expect(outcome.failed).toEqual([{ key: 'avatars/u1/a.png', error: '503 SlowDown' }]);
    expect(outcome.copied).toEqual(['handyman-documents/p1/d.pdf']);
  });

  it('skips files that are not valid storage keys rather than uploading them', async () => {
    put('.gitkeep', Buffer.from(''));
    put('avatars/u1/has space.png', PNG);

    const { result, target } = run();
    const outcome = await result;

    expect(outcome.unsafe.sort()).toEqual(['.gitkeep', 'avatars/u1/has space.png']);
    expect(target.uploads).toHaveLength(0);
  });

  it('falls back to application/octet-stream for bytes it cannot identify', async () => {
    put('receipts/u1/r.bin', Buffer.from('not a known format'));

    const { result, target } = run();
    await result;

    expect(target.uploads[0].contentType).toBe('application/octet-stream');
  });

  it('treats `_` in a key literally, so it never repoints an avatar that only LIKE-matches', async () => {
    put('avatars/u1/a_b.png', PNG);
    // `_` is a LIKE wildcard, so the query for `/avatars/u1/a_b.png` also
    // returns this other user's `a-b.png`. Only the exact match may change.
    const avatars = makeAvatars([
      'http://old/uploads/avatars/u1/a_b.png',
      'http://old/uploads/avatars/u1/a-b.png',
    ]);

    const { result } = run({ avatars });
    const outcome = await result;

    expect(outcome.avatarRowsUpdated).toBe(1);
    expect(avatars.rows).toEqual([
      `https://neon.example/${PUBLIC}/avatars/u1/a_b.png`,
      'http://old/uploads/avatars/u1/a-b.png',
    ]);
  });

  it('leaves an avatar alone if it changed between being read and being rewritten', async () => {
    put('avatars/u1/a.png', PNG);
    const avatars = makeAvatars(['http://old/uploads/avatars/u1/a.png']);
    const find = avatars.find;
    // A Google sign-in links the account and replaces the avatar after the
    // migration has read it but before it writes.
    avatars.find = async (suffix): Promise<IAvatarRow[]> => {
      const found = await find(suffix);
      avatars.rows[0] = 'https://lh3.googleusercontent.com/a/new-picture';
      return found;
    };

    const { result } = run({ avatars });
    const outcome = await result;

    expect(outcome.avatarRowsUpdated).toBe(0);
    expect(avatars.rows).toEqual(['https://lh3.googleusercontent.com/a/new-picture']);
  });

  it('records an unreadable directory as a failure and still migrates everything else', async () => {
    put('avatars/u1/a.png', PNG);
    put('handyman-documents/p1/d.pdf', PDF);
    const realReaddir = fsPromises.readdir.bind(fsPromises);
    const spy = jest
      .spyOn(fsPromises, 'readdir')
      .mockImplementation(((dir: string, options: unknown) =>
        String(dir).endsWith('avatars')
          ? Promise.reject(new Error('EACCES: permission denied'))
          : realReaddir(dir, options as never)) as never);

    try {
      const { result } = run();
      const outcome = await result;

      expect(outcome.failed).toEqual([
        { key: 'avatars/', error: 'could not list directory: EACCES: permission denied' },
      ]);
      expect(outcome.copied).toEqual(['handyman-documents/p1/d.pdf']);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not read the bytes of a file that is already in Neon', async () => {
    put('avatars/u1/a.png', PNG);
    const buckets = new Map([[PUBLIC, new Map([['avatars/u1/a.png', PNG]])]]);
    const spy = jest.spyOn(fsPromises, 'readFile');

    try {
      const { result } = run({ buckets });
      await result;

      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('listLocalKeys', () => {
  it('returns /-separated keys for regular files and ignores symlinks', async () => {
    const root = mkdtempSync(join(tmpdir(), 'list-local-'));
    try {
      mkdirSync(join(root, 'avatars', 'u1'), { recursive: true });
      writeFileSync(join(root, 'avatars', 'u1', 'a.png'), PNG);
      symlinkSync('/etc/passwd', join(root, 'avatars', 'u1', 'link.png'));

      await expect(listLocalKeys(root)).resolves.toEqual({
        keys: ['avatars/u1/a.png'],
        unreadable: [],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('createPrismaAvatarRows', () => {
  /** A PrismaClient stand-in whose `$transaction` resolves each queued update. */
  function makePrisma(
    users: Array<{ id: string; avatar: string | null }>,
    counts: (where: { id: string; avatar: string }) => number = (): number => 1,
  ): {
    prisma: IAvatarPrisma;
    findMany: jest.Mock;
    updateMany: jest.Mock;
    $transaction: jest.Mock;
  } {
    const findMany = jest.fn().mockResolvedValue(users);
    // Lazy, as Prisma's queries are: one runs only when it is awaited, and
    // awaiting it starts it as its own statement, outside any transaction.
    const queriesRun: Array<{ id: string; avatar: string }> = [];
    const updateMany = jest.fn((args: { where: { id: string; avatar: string } }) => ({
      then: (
        resolve: (value: { count: number }) => unknown,
        reject?: (reason: unknown) => unknown,
      ): Promise<unknown> => {
        queriesRun.push(args.where);
        return Promise.resolve({ count: counts(args.where) }).then(resolve, reject);
      },
    }));
    const $transaction = jest.fn((operations: unknown[]) => {
      // Fails if an adapter awaited any update before entering the transaction.
      expect(queriesRun).toEqual([]);
      return Promise.all(operations);
    });
    const prisma = { user: { findMany, updateMany }, $transaction } as unknown as IAvatarPrisma;
    return { prisma, findMany, updateMany, $transaction };
  }

  it('asks Prisma for avatars ending in the suffix and drops null avatars', async () => {
    const { prisma, findMany } = makePrisma([
      { id: 'u1', avatar: 'http://old/uploads/avatars/u1/a.png' },
      { id: 'u2', avatar: null },
    ]);

    const rows = await createPrismaAvatarRows(prisma).find('/avatars/u1/a.png');

    expect(findMany).toHaveBeenCalledWith({
      where: { avatar: { endsWith: '/avatars/u1/a.png' } },
      select: { id: true, avatar: true },
    });
    expect(rows).toEqual([{ id: 'u1', avatar: 'http://old/uploads/avatars/u1/a.png' }]);
  });

  it('updates each row only while its avatar still equals the value that was read', async () => {
    const { prisma, updateMany, $transaction } = makePrisma([]);

    await createPrismaAvatarRows(prisma).update(
      [
        { id: 'u1', avatar: 'old-1' },
        { id: 'u2', avatar: 'old-2' },
      ],
      'https://neon.example/fetchit-public/avatars/new.png',
    );

    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: 'u1', avatar: 'old-1' },
      data: { avatar: 'https://neon.example/fetchit-public/avatars/new.png' },
    });
    expect(updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'u2', avatar: 'old-2' },
      data: { avatar: 'https://neon.example/fetchit-public/avatars/new.png' },
    });
    // Both updates go in one transaction, as the pending queries themselves:
    // an adapter that awaited each update first would run them outside it.
    expect($transaction).toHaveBeenCalledTimes(1);
    const operations = $transaction.mock.calls[0][0] as unknown[];
    expect(operations).toHaveLength(2);
    expect(operations[0]).toBe(updateMany.mock.results[0].value);
    expect(operations[1]).toBe(updateMany.mock.results[1].value);
  });

  it('counts only the rows that actually changed', async () => {
    // u2 was changed by someone else after `find`, so its update matches nothing.
    const { prisma } = makePrisma([], (where) => (where.id === 'u2' ? 0 : 1));

    const changed = await createPrismaAvatarRows(prisma).update(
      [
        { id: 'u1', avatar: 'a' },
        { id: 'u2', avatar: 'b' },
        { id: 'u3', avatar: 'c' },
      ],
      'https://neon.example/x.png',
    );

    expect(changed).toBe(2);
  });

  it('changes nothing when there are no rows to update', async () => {
    const { prisma, updateMany } = makePrisma([]);

    const changed = await createPrismaAvatarRows(prisma).update([], 'https://neon.example/x.png');

    expect(changed).toBe(0);
    expect(updateMany).not.toHaveBeenCalled();
  });
});
