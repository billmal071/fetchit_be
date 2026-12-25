-- Bound the wait for the handyman_profiles lock. ADD COLUMN of a nullable
-- column without a default is a catalog-only change, but it still queues for
-- an ACCESS EXCLUSIVE lock; while queued, every later handyman_profiles query
-- queues behind it. If the lock is not granted within 5s the migration fails,
-- the deploy stops before the PM2 reload and the old process keeps serving.
-- The ALTER is a single statement, so a failure leaves nothing partial behind.
-- Prisma records the migration as failed, though, and a plain re-run of
-- `migrate deploy` refuses to continue (P3009) until that record is resolved:
-- confirm "handyman_profiles"."submitted_at" does not exist, then, against the same DATABASE_URL, run
--   pnpm exec prisma migrate resolve --rolled-back 20261210130000_add_handyman_submitted_at
-- and re-run the deploy.
SET lock_timeout = '5s';

-- AlterTable (additive, nullable: safe against the still-running old process)
ALTER TABLE "handyman_profiles" ADD COLUMN "submitted_at" TIMESTAMP(3);
