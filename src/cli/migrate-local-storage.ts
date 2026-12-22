/**
 * One-off migration: copy files the `local` driver wrote to disk into Neon
 * Object Storage, then point stored avatar URLs at their new home.
 *
 * Switching STORAGE_DRIVER does not move anything. Nothing records which
 * backend wrote a given key, so once the app runs on `neon` it looks every key
 * up in Neon, and anything still on disk stops resolving.
 *
 * Run ON THE SERVER, from APP_PATH, after a deploy with STORAGE_DRIVER=neon:
 *
 *   pnpm storage:migrate-local --dry-run   # list what would happen, change nothing
 *   pnpm storage:migrate-local             # do it
 *
 * It lives in src/ rather than scripts/ because the deploy ships only dist/,
 * so this compiles to dist/cli/migrate-local-storage.js and runs with plain
 * node. It reads the same `.env` the app does, validates it with the app's own
 * schema, and uploads through the app's own provider, so each key lands in the
 * bucket the app will look in (avatars/ and receipts/ in the public bucket,
 * handyman-documents/ in the private one).
 *
 * The deploy workflow also runs it after every successful deploy, with
 * `--only-if-neon` (a no-op on any other driver). Re-running is cheap: after
 * the first pass every key is already in Neon and is skipped.
 *
 * Safe to re-run: a key already in Neon at the same size is skipped. A key in
 * Neon at a DIFFERENT size is reported and left alone rather than overwritten.
 *
 * Avatars need more than a copy. `users.avatar` stores the full URL the old
 * driver handed out, not the key, so after copying `avatars/<...>` the rows
 * ending in `/avatars/<...>` are rewritten to the Neon URL. OAuth avatars are
 * external URLs that end in no migrated key, so they are never touched. This
 * only happens when the avatar's new URL is actually readable without a
 * signature (public bucket, or STORAGE_PUBLIC_BASE_URL); otherwise rewriting
 * would swap one dead link for another.
 *
 * Handyman documents need nothing further: their rows store the key and are
 * signed on read. Receipts have no server-side model to update.
 *
 * The local files are NOT deleted. Remove them by hand once the app is
 * verified against Neon.
 *
 * Interrupted runs: every step re-derives its state (remote HEAD, the
 * handyman_documents row), so re-running resumes. A document deleted while a
 * run was copying it, with the run stopped before its undo, leaves a rowless
 * object in Neon; the next run removes it while the local file still exists.
 * If the local file is already gone, run with `--reconcile-documents`: it
 * lists `handyman-documents/` in the bucket and removes objects no row
 * references (older than an hour, so an upload still committing is left
 * alone). Preview with `--dry-run --reconcile-documents`, and check the
 * database and bucket are the intended pair first.
 */
/* eslint-disable no-console -- standalone CLI: stdout is its interface */
import { existsSync, promises as fs } from 'fs';
import { join, relative, resolve, sep } from 'path';
import { HeadObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { PrismaClient } from '@prisma/client';
import configuration from '@/config/configuration';
import { HANDYMAN_DOCUMENT_PREFIX, validateEnv } from '@/config/env.validation';
import { buildPrismaClientConfig } from '@/database/prisma.service';
import { S3CompatibleStorageProvider } from '@/storage/providers/s3-compatible-storage.provider';
import { assertSafeStorageKey } from '@/storage/storage.util';
import { sniffFileType } from '@common/utils/file-type.util';
import type { IStorageUploadInput, IStoredObject } from '@/storage/interfaces';

/** Only users.avatar holds storage URLs; every other column holds a key. */
export const AVATAR_PREFIX = 'avatars';

/** A remote document younger than this may be an upload whose row has not committed yet. */
export const RECONCILE_GRACE_MS = 60 * 60 * 1000;

const FALLBACK_CONTENT_TYPE = 'application/octet-stream';

export interface IMigrationTarget {
  bucketFor(key: string): string;
  upload(input: IStorageUploadInput): Promise<IStoredObject>;
  /** Removes an object; used to undo an upload whose document was deleted mid-copy. */
  delete(key: string): Promise<void>;
  getUrl(key: string): string;
}

export interface IAvatarRow {
  id: string;
  avatar: string;
}

export interface IAvatarRows {
  /**
   * CANDIDATE rows whose avatar may end with `suffix`. Allowed to over-match:
   * Prisma's `endsWith` is a SQL LIKE, where `_` in a key is a wildcard.
   * migrateLocalStorage re-checks each candidate exactly before touching it.
   */
  find(suffix: string): Promise<IAvatarRow[]>;
  /**
   * Point each row at `url`, but only while its avatar still equals the value
   * `find` read (`row.avatar`, compared exactly). A row changed in between,
   * e.g. by a Google sign-in linking the account, is left alone. Returns how
   * many changed.
   */
  update(rows: IAvatarRow[], url: string): Promise<number>;
}

/** The slice of PrismaClient the avatar adapter uses, so tests can mock it. */
export interface IAvatarPrisma {
  user: {
    findMany(args: {
      where: { avatar: { endsWith: string } };
      select: { id: true; avatar: true };
    }): Promise<Array<{ id: string; avatar: string | null }>>;
    updateMany(args: { where: { id: string; avatar: string }; data: { avatar: string } }): unknown;
  };
  $transaction(operations: unknown[]): Promise<Array<{ count: number }>>;
}

/** `users.avatar` access for migrateLocalStorage, backed by Prisma. */
export function createPrismaAvatarRows(prisma: IAvatarPrisma): IAvatarRows {
  return {
    find: async (suffix) =>
      (
        await prisma.user.findMany({
          where: { avatar: { endsWith: suffix } },
          select: { id: true, avatar: true },
        })
      ).flatMap((row) => (row.avatar === null ? [] : [{ id: row.id, avatar: row.avatar }])),
    // Compare-and-set per row: `avatar: row.avatar` is an exact equality,
    // not a LIKE, so a value changed since `find` simply matches nothing.
    update: async (rows, url) =>
      (
        await prisma.$transaction(
          rows.map((row) =>
            prisma.user.updateMany({
              where: { id: row.id, avatar: row.avatar },
              data: { avatar: url },
            }),
          ),
        )
      ).reduce((sum, result) => sum + result.count, 0),
  };
}

export interface IMigrationOptions {
  /** STORAGE_LOCAL_ROOT, resolved. */
  root: string;
  target: IMigrationTarget;
  /** Size of the object in the bucket, or null if it is absent. */
  headObject(bucket: string, key: string): Promise<number | null>;
  avatars: IAvatarRows;
  /** Whether getUrl(key) resolves without a signature. */
  isPubliclyReadable(key: string): boolean;
  /**
   * Whether a handyman_documents row still references `key`. A KYC document
   * the handyman deleted is removed from the database (and from the active
   * storage backend) but its file may still sit on the local disk; copying it
   * would resurrect a deleted identity document in Neon. Keys under
   * `handyman-documents/` with no row are skipped. If the lookup throws, the key
   * is reported as failed and NOT copied (fail safe).
   */
  isDocumentReferenced?(key: string): Promise<boolean>;
  /**
   * Opt-in (`--reconcile-documents`): every `handyman-documents/` object in
   * the bucket. Objects no row references and older than RECONCILE_GRACE_MS
   * are deleted, recovering orphans whose local source is already gone.
   */
  listRemoteDocuments?(): Promise<Array<{ key: string; lastModified: Date }>>;
  now?: () => Date;
  dryRun: boolean;
  log?: (line: string) => void;
}

export interface IMigrationResult {
  copied: string[];
  alreadyPresent: string[];
  /** In the bucket at a different size: left alone, needs a human. */
  conflicts: string[];
  /** Not a valid storage key, so the app could never have produced it. */
  unsafe: string[];
  /** Handyman documents with no database row (deleted): not copied. */
  unreferenced: string[];
  /** Rowless document objects removed from the bucket (or that would be, in a dry run). */
  deleted: string[];
  failed: Array<{ key: string; error: string }>;
  /** users.avatar rows rewritten (or that would be, in a dry run). */
  avatarRowsUpdated: number;
  /** Avatars copied but whose URL would not resolve, so rows left alone. */
  avatarsNotPublic: string[];
}

export interface ILocalListing {
  keys: string[];
  /** Directories that could not be read; everything else is still listed. */
  unreadable: Array<{ dir: string; error: string }>;
}

/**
 * Every regular file under `root`, as a `/`-separated key. Symlinks are
 * skipped. A directory that cannot be read (permissions, say) is recorded and
 * skipped rather than aborting the walk, so one bad directory cannot stop
 * every other file from migrating.
 */
export async function listLocalKeys(root: string): Promise<ILocalListing> {
  const keys: string[] = [];
  const unreadable: ILocalListing['unreadable'] = [];

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      unreadable.push({
        dir: relative(root, dir).split(sep).join('/') || '.',
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.isFile()) {
        keys.push(relative(root, path).split(sep).join('/'));
      }
    }
  };

  await walk(root);
  return { keys: keys.sort(), unreadable };
}

const isAvatarKey = (key: string): boolean => key.split('/')[0] === AVATAR_PREFIX;

export async function migrateLocalStorage(options: IMigrationOptions): Promise<IMigrationResult> {
  const { root, target, headObject, avatars, isPubliclyReadable, dryRun } = options;
  const log = options.log ?? ((line: string): void => console.log(line));
  const verb = dryRun ? 'would copy' : 'copied';

  const result: IMigrationResult = {
    copied: [],
    alreadyPresent: [],
    conflicts: [],
    unsafe: [],
    unreferenced: [],
    deleted: [],
    failed: [],
    avatarRowsUpdated: 0,
    avatarsNotPublic: [],
  };

  // Keys now present in the target, so their avatar rows may be repointed.
  const inTarget: string[] = [];

  // The local tree may be gone entirely when only reconciling remote orphans.
  const listing: ILocalListing = existsSync(root)
    ? await listLocalKeys(root)
    : { keys: [], unreadable: [] };
  for (const { dir, error } of listing.unreadable) {
    result.failed.push({ key: `${dir}/`, error: `could not list directory: ${error}` });
    log(`  [FAIL]  ${dir}/ — could not list directory: ${error}`);
  }

  for (const key of listing.keys) {
    try {
      assertSafeStorageKey(key);
    } catch {
      result.unsafe.push(key);
      log(`  [skip]  ${key} — not a valid storage key, so the app never wrote it`);
      continue;
    }

    try {
      const isDocument = key.startsWith(`${HANDYMAN_DOCUMENT_PREFIX}/`);
      if (
        options.isDocumentReferenced &&
        isDocument &&
        !(await options.isDocumentReferenced(key))
      ) {
        // An earlier run's post-upload undo may have failed, leaving the object
        // in remote storage for a deleted document: remove it rather than skip
        // past it forever. Listed separately so a dry run shows the deletion.
        result.unreferenced.push(key);
        log(`  [skip]  ${key} — no handyman_documents row references it (deleted); not copied`);
        const bucket = target.bucketFor(key);
        if ((await headObject(bucket, key)) !== null) {
          if (!dryRun) await target.delete(key);
          result.deleted.push(key);
          log(`  [del ]  ${bucket}/${key} — ${dryRun ? 'would delete' : 'deleted'} (rowless)`);
        }
        continue;
      }
      const bucket = target.bucketFor(key);
      const path = join(root, key);
      // Size from stat, not the bytes: this runs after every deploy, and after
      // the first pass nearly every key is already in Neon, so reading each
      // file just to compare a length would make the no-op scale with disk.
      const { size } = await fs.stat(path);
      const existingSize = await headObject(bucket, key);

      if (existingSize !== null) {
        if (existingSize === size) {
          result.alreadyPresent.push(key);
          inTarget.push(key);
          log(`  [have]  ${bucket}/${key}`);
        } else {
          result.conflicts.push(key);
          log(
            `  [DIFF]  ${bucket}/${key} — already in Neon at ${existingSize} bytes, ` +
              `${size} on disk; left alone`,
          );
        }
        continue;
      }

      const body = await fs.readFile(path);
      const sniffed = sniffFileType(body);
      const contentType = sniffed?.mimeType ?? FALLBACK_CONTENT_TYPE;

      if (!dryRun) {
        await target.upload({ key, body, contentType });
        // The row can be deleted (and the app's own storage delete run) between
        // the lookup above and this upload, which would put the object back.
        // Deletion commits the row before touching storage, so a re-check after
        // the upload sees it: if the row is gone, take the object out again.
        if (
          options.isDocumentReferenced &&
          isDocument &&
          !(await options.isDocumentReferenced(key))
        ) {
          await target.delete(key);
          result.unreferenced.push(key);
          log(`  [undo]  ${bucket}/${key} — document deleted during the copy; object removed`);
          continue;
        }
      }
      result.copied.push(key);
      inTarget.push(key);
      log(
        `  [${dryRun ? 'plan' : 'put '}]  ${bucket}/${key} (${body.length} bytes, ${contentType})`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.failed.push({ key, error: message });
      log(`  [FAIL]  ${key} — ${message}`);
    }
  }

  if (options.listRemoteDocuments && options.isDocumentReferenced) {
    await reconcileRemoteDocuments(options, new Set(listing.keys), result, log);
  }

  for (const key of inTarget.filter(isAvatarKey)) {
    if (!isPubliclyReadable(key)) {
      result.avatarsNotPublic.push(key);
      continue;
    }

    const suffix = `/${key}`;
    const url = target.getUrl(key);

    try {
      // Exact re-check of every candidate, because the query underneath is a
      // LIKE: a `_` in the key would otherwise match any character there and
      // repoint an unrelated user's avatar. Over-matching is harmless only
      // because this filter runs before anything is written.
      const rows = (await avatars.find(suffix)).filter(
        (row) => row.avatar.endsWith(suffix) && row.avatar !== url,
      );
      const changed =
        rows.length === 0 ? 0 : dryRun ? rows.length : await avatars.update(rows, url);
      result.avatarRowsUpdated += changed;
      if (changed > 0) {
        log(`  [user]  ${dryRun ? 'would point' : 'pointed'} ${changed} avatar(s) at ${url}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.failed.push({ key, error: `avatar rewrite: ${message}` });
      log(`  [FAIL]  avatar rewrite for ${key} — ${message}`);
    }
  }

  const line = (label: string, value: string | number): void => log(`${label.padEnd(24)}${value}`);

  log('');
  line(`${verb}:`, result.copied.length);
  line('already in Neon:', result.alreadyPresent.length);
  line(`avatar rows ${dryRun ? 'to update' : 'updated'}:`, result.avatarRowsUpdated);
  if (result.conflicts.length) line('size conflicts:', `${result.conflicts.length} (left alone)`);
  if (result.unsafe.length) line('skipped, invalid key:', result.unsafe.length);
  if (result.unreferenced.length) line('skipped, deleted doc:', result.unreferenced.length);
  if (result.deleted.length) {
    line(`rowless ${dryRun ? 'to delete' : 'deleted'}:`, result.deleted.length);
  }
  if (result.avatarsNotPublic.length) {
    line(
      'avatars NOT repointed:',
      `${result.avatarsNotPublic.length} — their Neon URL would need a signature. Set ` +
        'STORAGE_NEON_PUBLIC_BUCKET (and keep `avatars` in STORAGE_NEON_PUBLIC_PREFIXES), then re-run.',
    );
  }
  if (result.failed.length) line('FAILED:', result.failed.length);

  return result;
}

/**
 * Removes `handyman-documents/` objects in the bucket that no row references
 * and whose local source is gone (keys still on disk were handled above).
 * A lookup failure fails that key; nothing is deleted on doubt.
 */
async function reconcileRemoteDocuments(
  options: IMigrationOptions,
  localKeys: Set<string>,
  result: IMigrationResult,
  log: (line: string) => void,
): Promise<void> {
  const { target, dryRun } = options;
  const cutoff = (options.now ?? ((): Date => new Date()))().getTime() - RECONCILE_GRACE_MS;
  let remote: Array<{ key: string; lastModified: Date }>;
  try {
    remote = await options.listRemoteDocuments!();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result.failed.push({ key: `${HANDYMAN_DOCUMENT_PREFIX}/`, error: `reconcile: ${message}` });
    log(`  [FAIL]  reconcile listing — ${message}`);
    return;
  }
  for (const { key, lastModified } of remote) {
    if (localKeys.has(key) || !key.startsWith(`${HANDYMAN_DOCUMENT_PREFIX}/`)) continue;
    if (lastModified.getTime() > cutoff) continue;
    try {
      if (await options.isDocumentReferenced!(key)) continue;
      if (!dryRun) await target.delete(key);
      result.deleted.push(key);
      log(
        `  [del ]  ${target.bucketFor(key)}/${key} — ${dryRun ? 'would delete' : 'deleted'} (rowless, no local file)`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.failed.push({ key, error: `reconcile: ${message}` });
      log(`  [FAIL]  reconcile ${key} — ${message}`);
    }
  }
}

const isNotFound = (error: unknown): boolean => {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404;
};

async function main(): Promise<number> {
  // A literal `--` (from `pnpm storage:migrate-local -- --dry-run`) is not an argument.
  const args = process.argv.slice(2).filter((arg) => arg !== '--');
  const known = ['--dry-run', '--only-if-neon', '--reconcile-documents'];
  const unknown = args.filter((arg) => !known.includes(arg));
  if (unknown.length) {
    console.error(
      `Unknown argument(s): ${unknown.join(' ')}\n` +
        'Usage: [--dry-run] [--only-if-neon] [--reconcile-documents]',
    );
    return 2;
  }
  const dryRun = args.includes('--dry-run');
  // For the deploy workflow, which runs this after every deploy: an
  // environment still on another driver has nothing to migrate INTO, so that
  // is a no-op rather than an error.
  const onlyIfNeon = args.includes('--only-if-neon');
  const reconcile = args.includes('--reconcile-documents');

  // The app's own file, with the app's precedence: Nest's ConfigModule reads
  // .env only and never overrides an already-exported variable, and neither
  // does loadEnvFile.
  if (existsSync('.env')) {
    process.loadEnvFile('.env');
  }

  try {
    validateEnv(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  const storage = configuration().storage;
  if (storage.driver !== 'neon' && onlyIfNeon) {
    console.log(`STORAGE_DRIVER is '${storage.driver}', not 'neon' - nothing to migrate.`);
    return 0;
  }
  if (storage.driver !== 'neon') {
    console.error(
      `STORAGE_DRIVER is '${storage.driver}'. This copies local files INTO Neon, so it needs ` +
        'STORAGE_DRIVER=neon and the Neon settings in .env — run it after a deploy that sets them.',
    );
    return 1;
  }

  const root = resolve(storage.local.root);
  if (!existsSync(root) && !reconcile) {
    console.log(`Nothing to migrate: ${root} does not exist.`);
    return 0;
  }

  const { neon } = storage;
  const client = new S3Client({
    region: neon.region,
    endpoint: neon.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: neon.accessKeyId, secretAccessKey: neon.secretAccessKey },
  });
  // Built exactly as StorageModule builds it, sharing this client, so routing
  // and URLs are the app's own.
  const provider = new S3CompatibleStorageProvider({
    endpoint: neon.endpoint,
    region: neon.region,
    bucket: neon.bucket,
    accessKeyId: neon.accessKeyId,
    secretAccessKey: neon.secretAccessKey,
    forcePathStyle: true,
    publicBaseUrl: storage.publicBaseUrl,
    publicBucket: neon.publicBucket,
    publicKeyPrefixes: neon.publicKeyPrefixes,
    providerName: 'neon',
    client,
  });

  const prisma = new PrismaClient(buildPrismaClientConfig().options);

  console.log(
    `${dryRun ? 'DRY RUN — nothing will be written.\n' : ''}` +
      `Migrating ${root} into Neon (private: ${neon.bucket}, public: ${neon.publicBucket ?? 'none'})\n`,
  );

  try {
    const result = await migrateLocalStorage({
      root,
      target: provider,
      dryRun,
      headObject: async (bucket, key) => {
        try {
          const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
          return head.ContentLength ?? 0;
        } catch (error) {
          if (isNotFound(error)) return null;
          throw error;
        }
      },
      isPubliclyReadable: (key) =>
        Boolean(storage.publicBaseUrl) ||
        (neon.publicBucket !== undefined && provider.bucketFor(key) === neon.publicBucket),
      avatars: createPrismaAvatarRows(prisma),
      isDocumentReferenced: async (key) =>
        (await prisma.handymanDocument.count({ where: { fileKey: key } })) > 0,
      listRemoteDocuments: reconcile
        ? async (): Promise<Array<{ key: string; lastModified: Date }>> => {
            const bucket = provider.bucketFor(`${HANDYMAN_DOCUMENT_PREFIX}/x`);
            const found: Array<{ key: string; lastModified: Date }> = [];
            let token: string | undefined;
            do {
              const page = await client.send(
                new ListObjectsV2Command({
                  Bucket: bucket,
                  Prefix: `${HANDYMAN_DOCUMENT_PREFIX}/`,
                  ContinuationToken: token,
                }),
              );
              for (const object of page.Contents ?? []) {
                // No timestamp: treat as brand new, so it is never deleted on doubt.
                if (object.Key) {
                  found.push({ key: object.Key, lastModified: object.LastModified ?? new Date() });
                }
              }
              token = page.IsTruncated ? page.NextContinuationToken : undefined;
            } while (token);
            return found;
          }
        : undefined,
    });

    const failed = result.failed.length + result.conflicts.length;
    if (failed === 0 && !dryRun) {
      console.log(
        `\nDone. Local files under ${root} were left in place; delete them once the app is verified.`,
      );
    }
    return failed === 0 ? 0 : 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
      process.exit(1);
    },
  );
}
