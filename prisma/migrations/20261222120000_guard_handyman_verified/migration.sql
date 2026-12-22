-- Database-level backstop for the handyman approval rule, so a write from an
-- older API worker still running during a rolling (PM2) reload cannot grant
-- VERIFIED under the old "any one document" rule. Migrations run before the
-- workers are replaced, so this is in force for the whole cutover.
--
-- A profile may only move INTO VERIFIED when it has an APPROVED government ID
-- and an APPROVED selfie and no document is still PENDING. The application
-- checks the same thing under the per-profile lock first, so this only fires
-- for a writer that skipped that check.
CREATE OR REPLACE FUNCTION handyman_profiles_guard_verified() RETURNS trigger AS $$
BEGIN
  IF NEW.verification_status = 'VERIFIED'
     AND OLD.verification_status IS DISTINCT FROM 'VERIFIED' THEN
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

CREATE TRIGGER handyman_profiles_guard_verified
  BEFORE UPDATE OF verification_status ON handyman_profiles
  FOR EACH ROW EXECUTE FUNCTION handyman_profiles_guard_verified();
