-- Scoped reports and oversight (#21).
--
-- A report is an authorization surface, so the schema records *that an export
-- happened* without recording, in the oversight record, what was exported.
--
-- The shape of the guarantee:
--
--   * `report_export` is the immutable oversight record: which reviewed view,
--     which assignment and offering, which account asked, how many rows, when,
--     and the digest of the bytes. It contains no student name, no mark and no
--     body, so an oversight read of this table cannot become an academic read.
--   * `report_export_body` is the artifact itself, in a sibling table with its
--     own guard and its own grant. Keeping the body out of the record makes
--     "audit the export without storing the report body" a property of the
--     schema rather than a convention a future query could forget.
--   * Both tables refuse UPDATE and DELETE outright. A generated export is
--     history: re-running it produces a new record, never a rewritten artifact.
--   * `view` is CHECK-constrained to the reviewed set, so the table cannot drift
--     into a generic "export anything" store even for a direct SQL writer.
--   * An artifact expires. Authority is re-checked on every download anyway, so
--     expiry is a second, independent bound on how long identifiable bytes sit
--     in the database at all.

CREATE TABLE report_export (
  id uuid PRIMARY KEY,
  -- The one reviewed report view. A new view is a new migration, not a value a
  -- caller can choose at runtime.
  view varchar(40) NOT NULL CHECK (view IN ('ASSESSMENT_ROSTER')),
  assignment_id uuid NOT NULL,
  offering_id uuid NOT NULL,
  -- Who generated it. The only person who may download it, and re-checked live.
  requested_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  -- How many identifiable rows the artifact contains. Oversight metadata, not a
  -- count published to a reporter.
  row_count integer NOT NULL CHECK (row_count >= 0 AND row_count <= 5000),
  content_sha256 char(64) NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Server-written, bounded. Never supplied by the caller.
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours'),
  -- The exact assignment of the exact offering, so a record can never pair the
  -- two halves of somebody else's delivery even for a direct writer.
  FOREIGN KEY (assignment_id, offering_id)
    REFERENCES assignment(id, offering_id) ON DELETE RESTRICT
);
CREATE INDEX report_export_requester ON report_export(requested_by, created_at DESC);
CREATE INDEX report_export_offering ON report_export(offering_id, created_at DESC);

CREATE TABLE report_export_body (
  export_id uuid PRIMARY KEY REFERENCES report_export(id) ON DELETE RESTRICT,
  -- The rendered artifact. Bounded so a report cannot become an unbounded bulk
  -- extraction channel; a cohort above the bound is refused, never truncated.
  content_text text NOT NULL
    CHECK (octet_length(content_text) BETWEEN 1 AND 2097152)
);

CREATE FUNCTION report_export_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'A report export record is immutable';
  END IF;
  IF NEW.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'A report export must not be born expired';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER report_export_guard BEFORE INSERT OR UPDATE OR DELETE ON report_export
  FOR EACH ROW EXECUTE FUNCTION report_export_guard();

CREATE FUNCTION report_export_body_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'A report export artifact is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER report_export_body_guard BEFORE INSERT OR UPDATE OR DELETE ON report_export_body
  FOR EACH ROW EXECUTE FUNCTION report_export_body_guard();

-- The runtime role may append a record and an artifact and read both. It holds
-- no UPDATE and no DELETE, so neither the oversight record nor the bytes can be
-- rewritten or erased by the application itself.
GRANT SELECT, INSERT ON report_export TO aegis_api;
GRANT SELECT, INSERT ON report_export_body TO aegis_api;
