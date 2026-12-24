-- Bound the wait for the users-table lock. ADD COLUMN of a nullable column
-- without a default is a catalog-only change, but it still queues for an
-- ACCESS EXCLUSIVE lock; while queued, every later users lookup (login, JWT
-- validation) queues behind it. If the lock is not granted within 5s the migration fails,
-- the deploy stops before the PM2 reload and the old process keeps serving.
-- The ALTER is a single statement, so a failure leaves nothing partial behind.
-- Prisma records the migration as failed, though, and a plain re-run of
-- `migrate deploy` refuses to continue (P3009) until that record is resolved:
-- confirm "users"."tokens_valid_after" does not exist, then, against the same DATABASE_URL, run
--   pnpm exec prisma migrate resolve --rolled-back 20261210120000_add_user_tokens_valid_after
-- and re-run the deploy.
SET lock_timeout = '5s';

-- AlterTable (additive, nullable: safe against the still-running old process)
ALTER TABLE "users" ADD COLUMN "tokens_valid_after" TIMESTAMP(3);
