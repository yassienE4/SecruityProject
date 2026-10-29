CREATE TYPE "OrgUnitKind" AS ENUM ('UNIVERSITY', 'FACULTY', 'DEPARTMENT');
CREATE TYPE "TermStatus" AS ENUM ('PLANNED', 'ACTIVE', 'CLOSED');
CREATE TYPE "OfferingStatus" AS ENUM ('DRAFT', 'OPEN', 'CLOSED', 'ARCHIVED');

-- Every academic organization node owns exactly one authorization organization row with the same
-- identifier, so existing grants keep referring to an immutable identity even when the academic
-- hierarchy changes. A node cannot exist without its authorization projection (fail closed).
CREATE TABLE org_unit (
  id uuid PRIMARY KEY,
  permission_organization_id uuid NOT NULL UNIQUE REFERENCES permission_organization(id) ON DELETE RESTRICT,
  parent_id uuid REFERENCES org_unit(id) ON DELETE RESTRICT,
  kind "OrgUnitKind" NOT NULL,
  code varchar(32) NOT NULL,
  name varchar(120) NOT NULL,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (permission_organization_id = id),
  CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{0,31}$'),
  CHECK (length(btrim(name)) > 0),
  CHECK (kind <> 'UNIVERSITY' OR parent_id IS NULL),
  CHECK (kind = 'UNIVERSITY' OR parent_id IS NOT NULL)
);
CREATE UNIQUE INDEX org_unit_code_key ON org_unit(code);
CREATE UNIQUE INDEX org_unit_single_university ON org_unit(kind) WHERE kind = 'UNIVERSITY';
CREATE INDEX org_unit_parent ON org_unit(parent_id);

CREATE FUNCTION org_unit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ancestor uuid;
  depth integer := 0;
  scope_ids uuid[];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Academic organization history cannot be deleted';
  END IF;
  IF TG_OP = 'UPDATE' AND (
    NEW.id <> OLD.id
    OR NEW.permission_organization_id <> OLD.permission_organization_id
    OR NEW.kind <> OLD.kind
    OR NEW.code <> OLD.code
    OR NEW.created_at <> OLD.created_at
  ) THEN
    RAISE EXCEPTION 'Organization identity, code and kind are immutable';
  END IF;
  -- Cycle prevention: walk the ancestry of the proposed parent before anything else so a
  -- self-reference or descendant reference is rejected as a cycle, not merely as a shape error.
  IF NEW.parent_id IS NOT NULL THEN
    ancestor := NEW.parent_id;
    WHILE ancestor IS NOT NULL LOOP
      IF ancestor = NEW.id THEN
        RAISE EXCEPTION 'Organization hierarchy cycle rejected';
      END IF;
      depth := depth + 1;
      IF depth > 64 THEN
        RAISE EXCEPTION 'Organization hierarchy exceeds the reviewed depth';
      END IF;
      SELECT parent_id INTO ancestor FROM org_unit WHERE id = ancestor;
    END LOOP;
  END IF;
  IF NEW.kind = 'UNIVERSITY' THEN
    IF NEW.parent_id IS NOT NULL THEN
      RAISE EXCEPTION 'The university root cannot have a parent';
    END IF;
  ELSIF NEW.kind = 'FACULTY' THEN
    IF NOT EXISTS (SELECT 1 FROM org_unit parent WHERE parent.id = NEW.parent_id AND parent.kind = 'UNIVERSITY') THEN
      RAISE EXCEPTION 'A faculty must belong to the university root';
    END IF;
  ELSE
    IF NOT EXISTS (SELECT 1 FROM org_unit parent WHERE parent.id = NEW.parent_id AND parent.kind = 'FACULTY') THEN
      RAISE EXCEPTION 'A department must belong to a faculty';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.parent_id IS DISTINCT FROM OLD.parent_id THEN
      -- Moving a node reinterprets the academic hierarchy in two places: the subtree that
      -- leaves its old position, and the subtree that gains a new child. Ancestors of the
      -- destination are deliberately excluded — a university-wide assignment is not
      -- organization-scoped, so it cannot be broadened by a move.
      WITH RECURSIVE moved AS (
        SELECT unit.id FROM org_unit unit WHERE unit.id = OLD.id
        UNION ALL
        SELECT child.id FROM org_unit child JOIN moved ON child.parent_id = moved.id
      ), destination AS (
        SELECT unit.id FROM org_unit unit WHERE unit.id = NEW.parent_id
        UNION ALL
        SELECT child.id FROM org_unit child JOIN destination ON child.parent_id = destination.id
      ), affected AS (
        SELECT id FROM moved UNION SELECT id FROM destination
      )
      SELECT array_agg(affected.id) INTO scope_ids FROM affected;
      IF EXISTS (
        SELECT 1 FROM role_assignment assignment
        WHERE assignment.scope_type = 'ORG_UNIT' AND assignment.revoked_at IS NULL
          AND assignment.org_unit_id = ANY (scope_ids)
      ) OR EXISTS (
        SELECT 1 FROM permission_organization_scope scope WHERE scope.org_unit_id = ANY (scope_ids)
      ) OR EXISTS (
        SELECT 1 FROM governance_delegation delegation
        WHERE delegation.revoked_at IS NULL AND delegation.scope_type = 'ORG_UNIT'
          AND delegation.org_unit_id = ANY (scope_ids)
      ) OR EXISTS (
        SELECT 1 FROM offering WHERE offering.org_unit_id = ANY (scope_ids)
      ) THEN
        RAISE EXCEPTION 'Organization move requires explicit delegated-authority reconciliation';
      END IF;
    END IF;
    UPDATE permission_organization SET label = NEW.name WHERE id = NEW.id;
    NEW.version := OLD.version + 1;
    NEW.updated_at := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER org_unit_guard BEFORE INSERT OR UPDATE OR DELETE ON org_unit
  FOR EACH ROW EXECUTE FUNCTION org_unit_guard();

CREATE TABLE academic_term (
  id uuid PRIMARY KEY,
  code varchar(32) NOT NULL UNIQUE,
  name varchar(120) NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  time_zone varchar(64) NOT NULL,
  status "TermStatus" NOT NULL DEFAULT 'PLANNED',
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{0,31}$'),
  CHECK (length(btrim(name)) > 0),
  CHECK (ends_at > starts_at),
  CHECK (ends_at <= starts_at + interval '400 days'),
  CHECK (time_zone ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,63}$')
);
CREATE INDEX academic_term_window ON academic_term(starts_at, ends_at);

CREATE FUNCTION academic_term_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Academic term history cannot be deleted';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = NEW.time_zone) THEN
    RAISE EXCEPTION 'Academic term requires a valid IANA time zone';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.status <> 'PLANNED' THEN
    RAISE EXCEPTION 'A new academic term starts as planned';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id <> OLD.id OR NEW.code <> OLD.code OR NEW.created_at <> OLD.created_at
      OR NEW.time_zone <> OLD.time_zone THEN
      RAISE EXCEPTION 'Academic term identity and display time zone are immutable';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
      (OLD.status = 'PLANNED' AND NEW.status = 'ACTIVE')
      OR (OLD.status = 'ACTIVE' AND NEW.status = 'CLOSED')
    ) THEN
      RAISE EXCEPTION 'Invalid academic term lifecycle transition % -> %', OLD.status, NEW.status;
    END IF;
    NEW.version := OLD.version + 1;
    NEW.updated_at := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER academic_term_guard BEFORE INSERT OR UPDATE OR DELETE ON academic_term
  FOR EACH ROW EXECUTE FUNCTION academic_term_guard();

CREATE TABLE course (
  id uuid PRIMARY KEY,
  department_id uuid NOT NULL REFERENCES org_unit(id) ON DELETE RESTRICT,
  code varchar(32) NOT NULL UNIQUE,
  title varchar(200) NOT NULL,
  description varchar(2000) NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{0,31}$'),
  CHECK (length(btrim(title)) > 0),
  CHECK (length(description) <= 2000)
);
CREATE INDEX course_department ON course(department_id);

CREATE FUNCTION course_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner_kind "OrgUnitKind";
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Catalog history cannot be deleted';
  END IF;
  SELECT kind INTO owner_kind FROM org_unit WHERE id = NEW.department_id;
  IF owner_kind IS DISTINCT FROM 'DEPARTMENT' THEN
    RAISE EXCEPTION 'A catalog course must belong to a department';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id <> OLD.id OR NEW.code <> OLD.code OR NEW.created_at <> OLD.created_at THEN
      RAISE EXCEPTION 'Catalog course identity is immutable';
    END IF;
    IF NEW.department_id IS DISTINCT FROM OLD.department_id THEN
      IF EXISTS (SELECT 1 FROM offering WHERE course_id = OLD.id) THEN
        RAISE EXCEPTION 'Course with offerings cannot change department without explicit scope reconciliation';
      END IF;
    END IF;
    NEW.version := OLD.version + 1;
    NEW.updated_at := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER course_guard BEFORE INSERT OR UPDATE OR DELETE ON course
  FOR EACH ROW EXECUTE FUNCTION course_guard();

-- A term-specific delivery. Repeats create separate offerings and keep the catalog identity
-- distinct, while the organization snapshot is fixed at creation and mirrored in the
-- authorization projection so a later hierarchy move cannot widen an existing grant.
CREATE TABLE offering (
  id uuid PRIMARY KEY,
  permission_offering_id uuid NOT NULL UNIQUE REFERENCES permission_offering(id) ON DELETE RESTRICT,
  course_id uuid NOT NULL REFERENCES course(id) ON DELETE RESTRICT,
  term_id uuid NOT NULL REFERENCES academic_term(id) ON DELETE RESTRICT,
  org_unit_id uuid NOT NULL REFERENCES org_unit(id) ON DELETE RESTRICT,
  section_code varchar(16) NOT NULL,
  status "OfferingStatus" NOT NULL DEFAULT 'DRAFT',
  archived_at timestamptz,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (permission_offering_id = id),
  CHECK (section_code ~ '^[A-Z0-9][A-Z0-9-]{0,15}$'),
  CHECK ((status = 'ARCHIVED') = (archived_at IS NOT NULL))
);
CREATE UNIQUE INDEX offering_delivery_key ON offering(course_id, term_id, section_code);
CREATE INDEX offering_organization ON offering(org_unit_id, status);
CREATE INDEX offering_term ON offering(term_id, status);

CREATE FUNCTION offering_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Offering history cannot be deleted';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT department_id INTO owner FROM course WHERE id = NEW.course_id;
    IF owner IS NULL OR owner <> NEW.org_unit_id THEN
      RAISE EXCEPTION 'An offering must belong to the department of its catalog course';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM permission_offering
      WHERE id = NEW.permission_offering_id AND org_unit_id = NEW.org_unit_id
    ) THEN
      RAISE EXCEPTION 'Offering authorization projection must match its organization snapshot';
    END IF;
    IF NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'A new offering starts as a draft';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'ARCHIVED' THEN
    RAISE EXCEPTION 'Archived offerings are read-only';
  END IF;
  IF (NEW.id, NEW.course_id, NEW.term_id, NEW.org_unit_id, NEW.permission_offering_id, NEW.created_at)
    IS DISTINCT FROM (OLD.id, OLD.course_id, OLD.term_id, OLD.org_unit_id, OLD.permission_offering_id, OLD.created_at) THEN
    RAISE EXCEPTION 'Offering identity and organization snapshot are immutable';
  END IF;
  IF NEW.section_code IS DISTINCT FROM OLD.section_code AND OLD.status <> 'DRAFT' THEN
    RAISE EXCEPTION 'Section code is fixed once the offering opens';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT (
      (OLD.status = 'DRAFT' AND NEW.status = 'OPEN')
      OR (OLD.status = 'OPEN' AND NEW.status = 'CLOSED')
      OR (OLD.status = 'CLOSED' AND NEW.status = 'ARCHIVED')
    ) THEN
      RAISE EXCEPTION 'Invalid offering lifecycle transition % -> %', OLD.status, NEW.status;
    END IF;
    IF NEW.status = 'ARCHIVED' THEN
      NEW.archived_at := clock_timestamp();
    END IF;
  ELSIF NEW.archived_at IS DISTINCT FROM OLD.archived_at THEN
    RAISE EXCEPTION 'Only archival sets the archive instant';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER offering_guard BEFORE INSERT OR UPDATE OR DELETE ON offering
  FOR EACH ROW EXECUTE FUNCTION offering_guard();

GRANT SELECT, INSERT, UPDATE ON org_unit, academic_term, course, offering TO aegis_api;
GRANT INSERT ON permission_organization, permission_offering TO aegis_api;
GRANT UPDATE (label) ON permission_organization TO aegis_api;
