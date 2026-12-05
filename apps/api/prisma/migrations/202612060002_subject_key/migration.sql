-- SRS M07-05: per-student data keys for sealed free text (crypto-shredding).
--
-- Each student gets one random 256-bit data key the first time free text about
-- them is sealed. Only its wrapped form is stored: AES-256-GCM under the
-- keyring's `record` key, which never enters PostgreSQL. Destroying the wrapped
-- key on an approved erasure leaves every envelope sealed under it unreadable,
-- without rewriting or deleting any retained academic row.
CREATE TABLE subject_key (
  id uuid PRIMARY KEY,
  person_id uuid NOT NULL UNIQUE REFERENCES person(id) ON DELETE RESTRICT,
  wrapping_key_version integer NOT NULL,
  wrapped_key bytea,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  destroyed_at timestamptz,
  CONSTRAINT subject_key_state CHECK (
    (wrapped_key IS NULL) = (destroyed_at IS NOT NULL) AND
    (wrapped_key IS NULL OR octet_length(wrapped_key) = 60) AND
    wrapping_key_version BETWEEN 1 AND 1000)
);

-- A key can only ever move from live to destroyed, once; it is never restored,
-- re-wrapped in place or deleted, whatever the caller's grants.
CREATE FUNCTION subject_key_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'subject_key rows are never deleted' USING ERRCODE = '42501';
  END IF;
  IF OLD.destroyed_at IS NOT NULL OR NEW.wrapped_key IS NOT NULL OR
     NEW.id <> OLD.id OR NEW.person_id <> OLD.person_id OR
     NEW.created_at <> OLD.created_at OR
     NEW.wrapping_key_version <> OLD.wrapping_key_version THEN
    RAISE EXCEPTION 'a subject key can only be destroyed, once' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER subject_key_guard BEFORE UPDATE OR DELETE ON subject_key
FOR EACH ROW EXECUTE FUNCTION subject_key_guard();

-- The only way to destroy a key: by account, for the erasure completion and for
-- a restore replaying that completion. Idempotent; returns whether a live key
-- was destroyed by this call.
CREATE FUNCTION subject_key_shred(p_user uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE destroyed integer;
BEGIN
  UPDATE subject_key SET wrapped_key = NULL, destroyed_at = clock_timestamp()
  WHERE destroyed_at IS NULL
  AND person_id = (SELECT person_id FROM user_account WHERE id = p_user);
  GET DIAGNOSTICS destroyed = ROW_COUNT;
  RETURN destroyed > 0;
END $$;
REVOKE ALL ON FUNCTION subject_key_shred(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION subject_key_shred(uuid) TO aegis_api, aegis_worker;

-- The API creates and reads keys; it has no UPDATE or DELETE of its own.
GRANT SELECT, INSERT ON subject_key TO aegis_api;
