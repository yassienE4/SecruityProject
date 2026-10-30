-- Scoped, in-app, plain-text announcements.
--
-- An announcement belongs to one offering (the authorization projection every
-- other scoped academic resource uses) and is authored, published and retired
-- one reviewed step at a time. There is no delete path: retirement withdraws it
-- from readers while keeping the row — and therefore the audit trail and the
-- published text — intact.
CREATE TYPE "AnnouncementStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'RETIRED');

CREATE TABLE announcement (
  id uuid PRIMARY KEY,
  offering_id uuid NOT NULL REFERENCES permission_offering(id) ON DELETE RESTRICT,
  title varchar(200) NOT NULL,
  body_plaintext varchar(4000) NOT NULL,
  status "AnnouncementStatus" NOT NULL DEFAULT 'DRAFT',
  created_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  published_by uuid REFERENCES user_account(id) ON DELETE RESTRICT,
  published_at timestamptz,
  retired_by uuid REFERENCES user_account(id) ON DELETE RESTRICT,
  retired_at timestamptz,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  CHECK (length(btrim(body_plaintext)) BETWEEN 1 AND 4000),
  -- A draft has never been shown; published and retired both retain the instant
  -- and author of the publication that readers saw.
  CHECK (status <> 'DRAFT' OR published_at IS NULL),
  CHECK (status = 'DRAFT' OR published_at IS NOT NULL),
  CHECK (published_at IS NULL OR published_by IS NOT NULL),
  CHECK ((status = 'RETIRED') = (retired_at IS NOT NULL)),
  CHECK (retired_at IS NULL OR retired_by IS NOT NULL),
  CHECK (published_at IS NULL OR retired_at IS NULL OR retired_at >= published_at)
);

-- Reader listing is always "published announcements of these offerings, newest
-- first", so the index matches that access path exactly.
CREATE INDEX announcement_reader ON announcement(status, published_at DESC, id DESC);
CREATE INDEX announcement_offering ON announcement(offering_id, status);

CREATE FUNCTION announcement_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE offering_state "OfferingStatus";
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Announcement history cannot be deleted; retire it instead';
  END IF;
  -- Read the owning offering with a share lock so a concurrent archival cannot
  -- interleave with publication of a new announcement for that offering.
  SELECT status INTO offering_state FROM offering WHERE id = NEW.offering_id FOR SHARE;
  IF offering_state IS NULL THEN
    RAISE EXCEPTION 'An announcement must belong to an existing offering';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'A new announcement starts as a draft';
    END IF;
    IF offering_state = 'ARCHIVED' THEN
      RAISE EXCEPTION 'Archived offerings are read-only for new announcements';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.offering_id, NEW.created_by, NEW.created_at)
    IS DISTINCT FROM (OLD.id, OLD.offering_id, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'Announcement identity and owning offering are immutable';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT (
      (OLD.status = 'DRAFT' AND NEW.status = 'PUBLISHED')
      OR (OLD.status = 'PUBLISHED' AND NEW.status = 'RETIRED')
    ) THEN
      RAISE EXCEPTION 'Invalid announcement lifecycle transition % -> %', OLD.status, NEW.status;
    END IF;
    -- Retiring is always available, including for an archived offering: it is
    -- the only way to withdraw text that should no longer be shown, and it never
    -- removes the record. Publishing into an archived offering is not allowed.
    IF NEW.status = 'PUBLISHED' THEN
      IF offering_state = 'ARCHIVED' THEN
        RAISE EXCEPTION 'Archived offerings are read-only for new announcements';
      END IF;
      NEW.published_at := clock_timestamp();
    ELSE
      NEW.retired_at := clock_timestamp();
    END IF;
  END IF;
  -- Published text is frozen: a correction is a new announcement, not a silent
  -- rewrite of what readers were told.
  IF OLD.status <> 'DRAFT'
    AND (NEW.title IS DISTINCT FROM OLD.title OR NEW.body_plaintext IS DISTINCT FROM OLD.body_plaintext) THEN
    RAISE EXCEPTION 'Published announcement text is immutable';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;

CREATE TRIGGER announcement_guard BEFORE INSERT OR UPDATE OR DELETE ON announcement
  FOR EACH ROW EXECUTE FUNCTION announcement_guard();

GRANT SELECT, INSERT, UPDATE ON announcement TO aegis_api;
