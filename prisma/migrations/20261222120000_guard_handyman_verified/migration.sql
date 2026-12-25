-- Bound the wait for the table locks. Each CREATE [OR REPLACE] TRIGGER below
-- queues for a SHARE ROW EXCLUSIVE lock on its table (handyman_profiles, then
-- handyman_documents). That lock conflicts with every INSERT/UPDATE/DELETE, so
-- behind a long-running transaction that has written to either table the DDL
-- waits, and while it waits every later KYC write to that table queues behind
-- it (reads do not). If a lock is not granted within 5s the migration fails,
-- the deploy stops before the PM2 reload and the old process keeps serving.
-- Prisma sends this file to Postgres as one multi-statement query, which runs
-- as a single implicit transaction: a failure rolls back every statement,
-- this SET included, and leaves nothing partial behind. On success the RESET
-- at the end of the file puts the session default back in the same
-- transaction, so the 5s bound does not outlive the migration on a
-- connection that is reused (the deploy migrates through a pooled endpoint).
--
-- The file is replayable: applying it to a database that already has some or
-- all of its functions and triggers succeeds and leaves the same definitions.
-- Functions use CREATE OR REPLACE FUNCTION and the row triggers CREATE OR
-- REPLACE TRIGGER (Postgres 14+), which swaps the definition in place under
-- the same SHARE ROW EXCLUSIVE lock as a plain CREATE TRIGGER. A constraint
-- trigger cannot use OR REPLACE, so the one below is created only if it is
-- missing. Nothing is dropped: DROP TRIGGER needs an ACCESS EXCLUSIVE lock on
-- the table, which would also block reads, and would leave the trigger absent
-- until the CREATE; this way no guard is ever absent during a replay and the
-- lock reasoning above is the same for a first run and a replay.
--
-- Recovery is therefore the same after ANY failure, whether the statements
-- rolled back (lock timeout) or the run was interrupted after Postgres
-- committed them but before Prisma recorded the migration as finished.
-- Prisma keeps a failed record and `migrate deploy` refuses to continue
-- (P3009) until it is resolved: against the same DATABASE_URL, run
--   pnpm exec prisma migrate resolve --rolled-back 20261222120000_guard_handyman_verified
-- and re-run the deploy. There is no need to check which triggers exist.
SET lock_timeout = '5s';

-- Database-level backstop for the handyman approval rule, so a write from an
-- older API worker still running during a rolling (PM2) reload cannot grant
-- VERIFIED under the old "any one document" rule. Migrations run before the
-- workers are replaced, so this is in force for the whole cutover.
--
-- A profile may only move INTO VERIFIED when it has an APPROVED government ID
-- and an APPROVED selfie and no document is still PENDING. The application
-- checks the same thing under the per-profile lock first, so this only fires
-- for a writer that skipped that check.
--
-- The count below is only current in a READ COMMITTED transaction. This
-- trigger runs after the UPDATE has taken the profile row lock, and in READ
-- COMMITTED each query in the function takes a new snapshot, so the count sees
-- every document INSERT, DELETE or re-type that held the lock before (triggers
-- 3 and 4 below make those take it). In REPEATABLE READ or SERIALIZABLE the
-- count reads the snapshot taken at the transaction's first query. A document
-- removal that commits after that snapshot only LOCKED the profile row, it
-- did not update it, so the approval's UPDATE gets no serialization failure
-- and the count would still see the removed document. So the move to VERIFIED
-- is refused outright in any other isolation level; the current setting is
-- transaction-wide and cannot change after the first query. Every application
-- path runs at the database default (no transaction sets an isolation level).
-- The other direction needs no such rule: a document writer on an old snapshot
-- locks a profile row that the approval UPDATED, which Postgres refuses with a
-- serialization failure.
CREATE OR REPLACE FUNCTION handyman_profiles_guard_verified() RETURNS trigger AS $$
BEGIN
  IF NEW.verification_status = 'VERIFIED'
     AND OLD.verification_status IS DISTINCT FROM 'VERIFIED' THEN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION
        'handyman profile % cannot be VERIFIED in a % transaction: the document check needs READ COMMITTED',
        NEW.id, upper(current_setting('transaction_isolation'))
        USING ERRCODE = 'check_violation';
    END IF;
    IF (
      SELECT count(DISTINCT d.type) FROM handyman_documents d
      WHERE d.handyman_profile_id = NEW.id
        AND d.status = 'APPROVED'
        AND d.type IN ('GOVERNMENT_ID', 'SELFIE')
    ) < 2 OR EXISTS (
      SELECT 1 FROM handyman_documents d
      WHERE d.handyman_profile_id = NEW.id AND d.status = 'PENDING'
    ) THEN
      RAISE EXCEPTION
        'handyman profile % cannot be VERIFIED: GOVERNMENT_ID and SELFIE must be approved and no document pending',
        NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER handyman_profiles_guard_verified
  BEFORE UPDATE OF verification_status ON handyman_profiles
  FOR EACH ROW EXECUTE FUNCTION handyman_profiles_guard_verified();

-- The rule above only holds if every writer of its inputs takes part. An older
-- worker's document review is a bare UPDATE of handyman_documents: no profile
-- lock, no profile status check, no profile version bump. The two triggers
-- below make any document review take part, whatever application version (or
-- operator session) issues it. Both fire only when a review field changes
-- (status, rejection_reason, reviewed_at); reviewed_by_id is left out on
-- purpose so the ON DELETE SET NULL from deleting a reviewing admin never
-- fires them.

-- 1. Serialise with the application's per-profile lock (same row, same lock
--    mode as PrismaService.withProfileLock) and freeze document statuses once
--    the profile is VERIFIED, so the evidence behind an approval cannot be
--    re-reviewed away afterwards. A writer that already holds the profile lock
--    re-locks its own row, which is free. A writer that does not (an older
--    worker) takes the document row first and the profile row second, the
--    reverse of the application's order, so such a review racing an
--    application review of the same document can deadlock; Postgres aborts one
--    of the two after deadlock_timeout and nothing partial is committed.
CREATE OR REPLACE FUNCTION handyman_documents_guard_review() RETURNS trigger AS $$
DECLARE
  profile_status text;
BEGIN
  SELECT p.verification_status::text INTO profile_status
  FROM handyman_profiles p
  WHERE p.id = NEW.handyman_profile_id
  FOR NO KEY UPDATE;

  IF profile_status = 'VERIFIED' AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION
      'handyman document % cannot change status: profile % is VERIFIED',
      NEW.id, NEW.handyman_profile_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER handyman_documents_guard_review
  BEFORE UPDATE ON handyman_documents
  FOR EACH ROW
  WHEN (
    OLD.status IS DISTINCT FROM NEW.status
    OR OLD.rejection_reason IS DISTINCT FROM NEW.rejection_reason
    OR OLD.reviewed_at IS DISTINCT FROM NEW.reviewed_at
  )
  EXECUTE FUNCTION handyman_documents_guard_review();

-- 2. Advance the profile version (updated_at, the token admin decisions are
--    checked against) for a review whose transaction did not write the profile
--    row itself. Deferred to commit so a transaction that manages the version
--    (the current application: bumpVersion / transitionVerificationStatus after
--    the document update) is recognised and left alone, and the version it
--    returned to its caller stays the committed one. "Wrote the profile row" is
--    read from the row's xmin; a write made inside a savepoint carries a
--    subtransaction id and is bumped once more, which only makes a held token
--    stale (the safe direction). The application uses no savepoints here.
--
--    A profile queued before submitted_at existed uses updated_at as its
--    submission boundary, which this bump moves; so, like the application's
--    first review of such a profile, the old updated_at is recorded as
--    submitted_at.
CREATE OR REPLACE FUNCTION handyman_documents_bump_profile_version() RETURNS trigger AS $$
BEGIN
  UPDATE handyman_profiles p
  SET updated_at = GREATEST(
        date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC'),
        p.updated_at + interval '1 millisecond'
      ),
      submitted_at = CASE
        WHEN p.submitted_at IS NULL AND p.verification_status = 'DOCUMENTS_SUBMITTED'
          THEN p.updated_at
        ELSE p.submitted_at
      END
  WHERE p.id = NEW.handyman_profile_id
    AND p.xmin <> pg_current_xact_id()::xid;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- A constraint trigger has no OR REPLACE form, so on a replay the existing one
-- is kept (its definition can only have come from this file) instead of being
-- dropped and recreated. The function above is replaced either way.
DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    WHERE t.tgname = 'handyman_documents_bump_profile_version'
      AND t.tgrelid = 'handyman_documents'::regclass
  ) THEN
    CREATE CONSTRAINT TRIGGER handyman_documents_bump_profile_version
      AFTER UPDATE ON handyman_documents
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW
      WHEN (
        OLD.status IS DISTINCT FROM NEW.status
        OR OLD.rejection_reason IS DISTINCT FROM NEW.rejection_reason
        OR OLD.reviewed_at IS DISTINCT FROM NEW.reviewed_at
      )
      EXECUTE FUNCTION handyman_documents_bump_profile_version();
  END IF;
END;
$do$;

-- 3. The same for the SET of documents. The approval rule counts a profile's
--    documents, and a count locks nothing: an INSERT or DELETE that commits
--    between the approval's count and its profile UPDATE would leave a VERIFIED
--    profile with a PENDING document, or without a required approved one. So a
--    document INSERT or DELETE takes the same profile row lock (it either
--    commits before the approval counts, or waits for the approval) and is
--    refused once the profile is VERIFIED. The current application already
--    refuses both under its own lock for a VERIFIED profile (uploads and
--    deletes are allowed only while UNVERIFIED, PROFILE_COMPLETE or REJECTED),
--    so this only fires for a writer that skipped that check.
--
--    Deleting the profile itself (or its user) still cascades: by the time the
--    ON DELETE CASCADE delete of a document runs, the parent row is already
--    deleted by the same transaction, so the SELECT below finds no row, takes
--    no lock and refuses nothing. An INSERT for a profile that does not exist
--    is likewise passed on to the foreign key, which rejects it.
--
--    Lock order is as in 1: a DELETE from a writer that does not hold the
--    profile lock takes the document row first and the profile row second, so
--    it can deadlock with an application review of that same document;
--    Postgres aborts one of the two and nothing partial is committed.
CREATE OR REPLACE FUNCTION handyman_documents_guard_membership() RETURNS trigger AS $$
DECLARE
  doc handyman_documents%ROWTYPE;
  profile_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    doc := OLD;
  ELSE
    doc := NEW;
  END IF;

  SELECT p.verification_status::text INTO profile_status
  FROM handyman_profiles p
  WHERE p.id = doc.handyman_profile_id
  FOR NO KEY UPDATE;

  IF profile_status = 'VERIFIED' THEN
    RAISE EXCEPTION
      'handyman document % cannot be %: profile % is VERIFIED',
      doc.id,
      CASE TG_OP WHEN 'DELETE' THEN 'removed' ELSE 'added' END,
      doc.handyman_profile_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN doc;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER handyman_documents_guard_membership
  BEFORE INSERT OR DELETE ON handyman_documents
  FOR EACH ROW EXECUTE FUNCTION handyman_documents_guard_membership();

-- 4. The same for WHICH document counts for WHICH profile. A document's type
--    and its profile are inputs of the approval rule too, and an UPDATE that
--    changes either one changes no review field and is no INSERT or DELETE,
--    so none of the triggers above sees it: re-typing an approved government
--    ID, or re-pointing it at another profile, would leave a VERIFIED profile
--    without a required approval (and re-pointing a PENDING document at a
--    VERIFIED profile would leave that one with a pending document). So an
--    UPDATE that changes type or handyman_profile_id takes the profile row
--    lock of the old and of the new parent and is refused while either one is
--    VERIFIED. No application version issues such an UPDATE; this only fires
--    for manual SQL or a future writer.
--
--    Only those two columns are watched. An UPDATE of anything else (file_key,
--    file_name, ...) on a VERIFIED profile's document does not fire this
--    trigger and stays allowed.
--
--    When two profiles are involved their rows are locked in id order,
--    whichever is the old and whichever the new one, so two opposite re-points
--    cannot deadlock on the profile rows. BEFORE ROW triggers fire in name
--    order and this one sorts before handyman_documents_guard_review, so for an
--    UPDATE that also changes a review field both locks are taken here, in
--    that order, and the review trigger then re-locks a row already held.
--    A profile id that does not exist locks nothing and is left to the
--    foreign key.
CREATE OR REPLACE FUNCTION handyman_documents_guard_identity() RETURNS trigger AS $$
DECLARE
  parent record;
BEGIN
  FOR parent IN
    SELECT p.id, p.verification_status::text AS verification_status
    FROM handyman_profiles p
    WHERE p.id IN (OLD.handyman_profile_id, NEW.handyman_profile_id)
    ORDER BY p.id
    FOR NO KEY UPDATE
  LOOP
    IF parent.verification_status = 'VERIFIED' THEN
      RAISE EXCEPTION
        'handyman document % cannot change type or profile: profile % is VERIFIED',
        NEW.id, parent.id
        USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER handyman_documents_guard_identity
  BEFORE UPDATE ON handyman_documents
  FOR EACH ROW
  WHEN (
    OLD.type IS DISTINCT FROM NEW.type
    OR OLD.handyman_profile_id IS DISTINCT FROM NEW.handyman_profile_id
  )
  EXECUTE FUNCTION handyman_documents_guard_identity();

-- End of the bounded section (see the top of the file).
RESET lock_timeout;
