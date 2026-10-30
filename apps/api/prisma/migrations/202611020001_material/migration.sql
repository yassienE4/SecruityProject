-- Published teaching materials.
--
-- A material binds one already-received `private_file` receipt to one offering
-- and moves through a reviewed lifecycle: a draft is created, published once,
-- then retired once. There is no delete path, so retirement withdraws the entry
-- from readers while the row, its file link and its audit history survive.
--
-- The file itself is never copied here: `file_id` references the receipt and its
-- offering, so a material can only ever point at a receipt of its own offering.
-- That composite key is the relational half of "correctly scoped"; the trigger
-- is the other half and refuses publication of anything the scanner has not
-- marked clean.
CREATE TYPE "MaterialStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'RETIRED');

-- The receipt identity is already unique; this pair exists so a material cannot
-- hold a composite reference to a receipt from another offering. It adds an
-- index only and leaves `private_file_guard()` untouched.
ALTER TABLE private_file
  ADD CONSTRAINT private_file_id_offering_id_key UNIQUE (id, offering_id);

CREATE TABLE material (
  id uuid PRIMARY KEY,
  offering_id uuid NOT NULL REFERENCES permission_offering(id) ON DELETE RESTRICT,
  file_id uuid NOT NULL,
  title varchar(200) NOT NULL,
  status "MaterialStatus" NOT NULL DEFAULT 'DRAFT',
  created_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  published_by uuid REFERENCES user_account(id) ON DELETE RESTRICT,
  published_at timestamptz,
  retired_by uuid REFERENCES user_account(id) ON DELETE RESTRICT,
  retired_at timestamptz,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  -- A draft has never been shown; published and retired both retain the instant
  -- and author of the publication that readers saw.
  CHECK (status <> 'DRAFT' OR published_at IS NULL),
  CHECK (status = 'DRAFT' OR published_at IS NOT NULL),
  CHECK (published_at IS NULL OR published_by IS NOT NULL),
  CHECK ((status = 'RETIRED') = (retired_at IS NOT NULL)),
  CHECK (retired_at IS NULL OR retired_by IS NOT NULL),
  CHECK (published_at IS NULL OR retired_at IS NULL OR retired_at >= published_at),
  -- One receipt backs at most one material, so the same bytes cannot be
  -- published twice under two titles.
  CONSTRAINT material_file_id_key UNIQUE (file_id),
  -- The receipt must belong to this material's offering. Cross-offering
  -- publication is therefore a foreign-key refusal, not merely a service check.
  CONSTRAINT material_file_offering_fkey
    FOREIGN KEY (file_id, offering_id)
    REFERENCES private_file(id, offering_id) ON DELETE RESTRICT
);

-- Reader listing is "published materials of these offerings, newest first".
CREATE INDEX material_reader ON material(status, published_at DESC, id DESC);
CREATE INDEX material_offering ON material(offering_id, status);
CREATE INDEX material_author ON material(created_at DESC, id DESC);

CREATE FUNCTION material_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE offering_state "OfferingStatus";
        file_state "PrivateFileStatus";
        file_scanned_at timestamptz;
        file_signature varchar(160);
        file_deleted_at timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Material history cannot be deleted; retire it instead';
  END IF;
  -- Read the owning offering with a share lock so a concurrent archival cannot
  -- interleave with publication of a new material for that offering.
  SELECT status INTO offering_state FROM offering WHERE id = NEW.offering_id FOR SHARE;
  IF offering_state IS NULL THEN
    RAISE EXCEPTION 'A material must belong to an existing offering';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'A new material starts as a draft';
    END IF;
    IF offering_state = 'ARCHIVED' THEN
      RAISE EXCEPTION 'Archived offerings are read-only for new materials';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.offering_id, NEW.file_id, NEW.created_by, NEW.created_at)
    IS DISTINCT FROM (OLD.id, OLD.offering_id, OLD.file_id, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'Material identity, owning offering and backing file are immutable';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT (
      (OLD.status = 'DRAFT' AND NEW.status = 'PUBLISHED')
      OR (OLD.status = 'PUBLISHED' AND NEW.status = 'RETIRED')
    ) THEN
      RAISE EXCEPTION 'Invalid material lifecycle transition % -> %', OLD.status, NEW.status;
    END IF;
    IF NEW.status = 'PUBLISHED' THEN
      IF offering_state = 'ARCHIVED' THEN
        RAISE EXCEPTION 'Archived offerings are read-only for new materials';
      END IF;
      -- The publication gate. It reads the receipt's live verdict inside the
      -- same transaction as the status change, so a receipt that was never
      -- scanned, was rejected, or was demoted to ERROR cannot be published.
      -- The download path re-checks the identical conditions on every request,
      -- because a CLEAN receipt can still be demoted after publication.
      SELECT status, scanned_at, scan_signature, deleted_at
        INTO file_state, file_scanned_at, file_signature, file_deleted_at
        FROM private_file WHERE id = NEW.file_id;
      IF file_state IS NULL THEN
        RAISE EXCEPTION 'A material must reference an existing receipt';
      END IF;
      IF file_deleted_at IS NOT NULL THEN
        RAISE EXCEPTION 'A clean scanned file is required to publish a material';
      END IF;
      IF file_state <> 'CLEAN' OR file_scanned_at IS NULL OR file_signature IS DISTINCT FROM 'OK' THEN
        RAISE EXCEPTION 'A clean scanned file is required to publish a material';
      END IF;
      NEW.published_at := clock_timestamp();
    ELSE
      NEW.retired_at := clock_timestamp();
    END IF;
  END IF;
  -- A published title is frozen: a correction is a new material, not a silent
  -- rewrite of what readers were given.
  IF OLD.status <> 'DRAFT' AND NEW.title IS DISTINCT FROM OLD.title THEN
    RAISE EXCEPTION 'Published material title is immutable';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;

CREATE TRIGGER material_guard BEFORE INSERT OR UPDATE OR DELETE ON material
  FOR EACH ROW EXECUTE FUNCTION material_guard();

-- No DELETE grant: the only withdrawal path is retirement.
GRANT SELECT, INSERT, UPDATE ON material TO aegis_api;
