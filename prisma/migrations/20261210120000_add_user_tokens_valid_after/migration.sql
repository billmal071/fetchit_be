-- AlterTable (additive, nullable: safe against the still-running old process)
ALTER TABLE "users" ADD COLUMN "tokens_valid_after" TIMESTAMP(3);
