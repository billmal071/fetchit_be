-- Bound the wait for the users-table lock. ADD COLUMN of a nullable column
-- without a default is a catalog-only change, but it still queues for an
-- ACCESS EXCLUSIVE lock; while queued, every later users lookup (login, JWT
-- validation) queues behind it. If the lock is not granted within 5s the
-- migration fails, the deploy stops before the PM2 reload, the old process
-- keeps serving, and the deploy can simply be retried.
SET lock_timeout = '5s';

-- AlterTable (additive, nullable: safe against the still-running old process)
ALTER TABLE "users" ADD COLUMN "tokens_valid_after" TIMESTAMP(3);
