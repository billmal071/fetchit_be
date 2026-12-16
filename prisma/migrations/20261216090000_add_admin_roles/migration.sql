-- CreateEnum
CREATE TYPE "AdminRole" AS ENUM ('SUPER_ADMIN', 'OPERATIONS', 'SUPPORT', 'VIEWER');

-- AlterTable
ALTER TABLE "users" ADD COLUMN "admin_role" "AdminRole";

-- Every existing admin could do everything until now; keep it that way.
UPDATE "users" SET "admin_role" = 'SUPER_ADMIN' WHERE "role" = 'ADMIN';
