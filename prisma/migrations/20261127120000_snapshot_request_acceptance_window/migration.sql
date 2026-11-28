-- A request now carries its own copy of the offer-acceptance window, taken when it is
-- created (or reopened), so an admin editing shopping_config.offer_acceptance_window_minutes
-- can no longer expire requests that already exist.
--
-- The column keeps a DEFAULT for the deploy: the previous application version is still running
-- and does not supply the column, so a request it creates must get the CURRENT configured
-- window (not a constant) or it would expire on the wrong schedule. The new code always
-- supplies the value explicitly. Drop the default in a later migration once every writer runs it.
CREATE FUNCTION "shopping_request_default_acceptance_window"() RETURNS INTEGER
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    (SELECT "offer_acceptance_window_minutes" FROM "shopping_config" WHERE "id" = 1),
    1440
  )
$$;

ALTER TABLE "shopping_requests"
  ADD COLUMN "offer_acceptance_window_minutes" INTEGER NOT NULL
  DEFAULT "shopping_request_default_acceptance_window"();

-- BACKFILL START
-- Existing requests get the CURRENT configured window, so what the lazy expiry does for them
-- today is unchanged by this migration. Idempotent: rows already equal to it are not touched.
UPDATE "shopping_requests" r
SET "offer_acceptance_window_minutes" = c."offer_acceptance_window_minutes"
FROM "shopping_config" c
WHERE c."id" = 1
  AND r."offer_acceptance_window_minutes" IS DISTINCT FROM c."offer_acceptance_window_minutes";
-- BACKFILL END

ALTER TABLE "shopping_requests"
  ADD CONSTRAINT "shopping_requests_offer_acceptance_window_minutes_check"
  CHECK ("offer_acceptance_window_minutes" >= 1);
