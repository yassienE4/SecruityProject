-- Assignments and per-student extensions.
--
-- This migration also establishes the shared lock/version protocol that the
-- later submission/receipt (#17), grade-draft (#18) and publication (#19)
-- slices join. The single serialization point is the `assignment` row:
-- `SELECT ... FOR UPDATE` on it, then read `eligibility_version`,
-- `results_published_at` and `max_score`, then write, then advance
-- `eligibility_version`. `results_published_at` is the first-publication marker
-- this slice only guards; #19 sets it under the same row lock.
--
-- The maximum score is integer-exact on purpose: grades are never stored or
-- compared as binary floating point, so no denominator can drift by rounding.

-- Composite key targets so an extension can be bound to the exact enrollment
-- (and the exact student of that enrollment) of the exact offering, not merely
-- to a loose enrollment identifier.
ALTER TABLE enrollment ADD CONSTRAINT enrollment_id_offering UNIQUE (id, offering_id);
ALTER TABLE enrollment ADD CONSTRAINT enrollment_id_person_offering UNIQUE (id, person_id, offering_id);

CREATE TABLE assignment (
  id uuid PRIMARY KEY,
  offering_id uuid NOT NULL REFERENCES offering(id) ON DELETE RESTRICT,
  title varchar(200) NOT NULL,
  instructions_plaintext varchar(8000) NOT NULL DEFAULT '',
  due_at timestamptz NOT NULL,
  due_time_zone varchar(64) NOT NULL,
  -- Integer-exact and bounded: no float for an assessed denominator.
  max_score integer NOT NULL CHECK (max_score BETWEEN 1 AND 10000),
  -- Monotonic eligibility revision. Every eligibility-affecting change takes the
  -- assignment row lock and advances this value by at least one.
  eligibility_version integer NOT NULL DEFAULT 0 CHECK (eligibility_version >= 0),
  -- First-publication marker. NULL until the first grade revision is published;
  -- frozen once set. #19 owns the transition; this slice only reads it.
  results_published_at timestamptz,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  updated_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  CHECK (due_time_zone ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,63}$'),
  -- Composite key target: an extension must point at this exact
  -- (assignment, offering) pair, never a loose identifier.
  UNIQUE (id, offering_id)
);
CREATE INDEX assignment_offering ON assignment(offering_id, due_at);
CREATE INDEX assignment_due ON assignment(due_at);

CREATE FUNCTION assignment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  offering_state "OfferingStatus";
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Assignment history cannot be deleted';
  END IF;
  SELECT status INTO offering_state FROM offering WHERE id = NEW.offering_id;
  IF offering_state IS NULL THEN
    RAISE EXCEPTION 'An assignment must belong to an existing offering';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = NEW.due_time_zone) THEN
    RAISE EXCEPTION 'An assignment requires a valid IANA display time zone';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF offering_state = 'ARCHIVED' THEN
      RAISE EXCEPTION 'Archived offerings are read-only for assignments';
    END IF;
    -- A new assignment has never published a result, and starts at revision 0.
    IF NEW.results_published_at IS NOT NULL OR NEW.eligibility_version <> 0 THEN
      RAISE EXCEPTION 'A new assignment has no published result and starts at eligibility version 0';
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.offering_id, NEW.created_by, NEW.created_at)
    IS DISTINCT FROM (OLD.id, OLD.offering_id, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'Assignment identity and owning offering are immutable';
  END IF;

  -- The first-publication marker is append-only: it is set once and never
  -- cleared or moved. #19 sets it under the same assignment row lock.
  IF OLD.results_published_at IS NOT NULL
    AND NEW.results_published_at IS DISTINCT FROM OLD.results_published_at THEN
    RAISE EXCEPTION 'The first-publication marker is immutable';
  END IF;

  -- Freeze at the instant a result exists, including the statement that first
  -- sets the marker: a caller cannot publish and change the denominator in the
  -- same write.
  IF NEW.results_published_at IS NOT NULL THEN
    IF NEW.max_score IS DISTINCT FROM OLD.max_score THEN
      RAISE EXCEPTION 'Assignment maximum score is frozen after the first publication';
    END IF;
    IF NEW.due_at IS DISTINCT FROM OLD.due_at THEN
      RAISE EXCEPTION 'Assignment deadline cannot be reinterpreted after the first publication';
    END IF;
  END IF;

  -- Eligibility revisions only move forward. A caller may advance the value
  -- explicitly (receipt/scan/extension flows) and an assessment-parameter change
  -- advances it at least once by itself.
  IF NEW.eligibility_version < OLD.eligibility_version THEN
    RAISE EXCEPTION 'Assignment eligibility version cannot move backwards';
  END IF;
  IF NEW.due_at IS DISTINCT FROM OLD.due_at
    OR NEW.max_score IS DISTINCT FROM OLD.max_score
    OR (OLD.results_published_at IS NULL AND NEW.results_published_at IS NOT NULL) THEN
    NEW.eligibility_version := GREATEST(NEW.eligibility_version, OLD.eligibility_version + 1);
  END IF;

  -- `version` is the concurrency token for the assignment's *authored content*,
  -- not for eligibility. An extension or receipt write advances only
  -- `eligibility_version`, so it must not invalidate an editor's expectedVersion
  -- for a title or denominator they never touched.
  IF (NEW.title, NEW.instructions_plaintext, NEW.due_at, NEW.due_time_zone,
      NEW.max_score, NEW.results_published_at)
    IS DISTINCT FROM
     (OLD.title, OLD.instructions_plaintext, OLD.due_at, OLD.due_time_zone,
      OLD.max_score, OLD.results_published_at) THEN
    NEW.version := OLD.version + 1;
  ELSE
    NEW.version := OLD.version;
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER assignment_guard BEFORE INSERT OR UPDATE OR DELETE ON assignment
  FOR EACH ROW EXECUTE FUNCTION assignment_guard();

-- An extension binds the exact enrollment of the exact assignment. The two
-- composite foreign keys make a wrong-offering reference impossible at the
-- relational boundary; the guard below additionally refuses a withdrawn
-- enrollment, an archived offering, a post-publication extension and any
-- deadline that is not later than the assignment's own deadline.
CREATE TABLE extension (
  id uuid PRIMARY KEY,
  assignment_id uuid NOT NULL,
  enrollment_id uuid NOT NULL,
  -- Denormalized solely so the composite foreign keys can be checked against
  -- the same offering: the pair (assignment, enrollment) is what is bound.
  offering_id uuid NOT NULL,
  -- The student the extension is for. Carried explicitly so the database can
  -- refuse an extension that names one person and an enrollment belonging to
  -- somebody else, rather than trusting the service to compare them.
  person_id uuid NOT NULL,
  new_due_at timestamptz NOT NULL,
  reason varchar(500) NOT NULL,
  created_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  changed_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  FOREIGN KEY (assignment_id, offering_id)
    REFERENCES assignment(id, offering_id) ON DELETE RESTRICT,
  FOREIGN KEY (enrollment_id, offering_id)
    REFERENCES enrollment(id, offering_id) ON DELETE RESTRICT,
  -- The exact enrollment of the exact student in the exact offering. A row that
  -- pairs one student with another student's enrollment cannot be written even
  -- by a direct SQL writer.
  FOREIGN KEY (enrollment_id, person_id, offering_id)
    REFERENCES enrollment(id, person_id, offering_id) ON DELETE RESTRICT,
  -- One extension per exact student and exact assignment: a second record for
  -- the same pair is an edit of this row, not a second competing deadline.
  UNIQUE (assignment_id, enrollment_id)
);
CREATE INDEX extension_assignment ON extension(assignment_id);
CREATE INDEX extension_enrollment ON extension(enrollment_id);

CREATE FUNCTION extension_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  assignment_due timestamptz;
  published_at timestamptz;
  offering_state "OfferingStatus";
  enrollment_state varchar(16);
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Extension history cannot be deleted';
  END IF;

  -- Share-lock the assignment row: a publisher holding it FOR UPDATE and an
  -- extension write therefore cannot interleave even for a direct SQL writer.
  SELECT a.due_at, a.results_published_at, o.status
    INTO assignment_due, published_at, offering_state
    FROM assignment a JOIN offering o ON o.id = a.offering_id
    WHERE a.id = NEW.assignment_id
    FOR SHARE OF a;
  IF assignment_due IS NULL THEN
    RAISE EXCEPTION 'An extension must belong to an existing assignment';
  END IF;
  SELECT status INTO enrollment_state FROM enrollment WHERE id = NEW.enrollment_id;
  IF enrollment_state IS DISTINCT FROM 'ENROLLED' THEN
    RAISE EXCEPTION 'An extension requires a live enrollment';
  END IF;
  IF offering_state = 'ARCHIVED' THEN
    RAISE EXCEPTION 'Archived offerings are read-only for extensions';
  END IF;
  IF published_at IS NOT NULL THEN
    RAISE EXCEPTION 'Extensions cannot be recorded after the first publication';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.version <> 0 THEN
      RAISE EXCEPTION 'A new extension starts at version 0';
    END IF;
  ELSE
    IF (NEW.id, NEW.assignment_id, NEW.enrollment_id, NEW.offering_id, NEW.created_by, NEW.created_at)
      IS DISTINCT FROM (OLD.id, OLD.assignment_id, OLD.enrollment_id, OLD.offering_id, OLD.created_by, OLD.created_at) THEN
      RAISE EXCEPTION 'Extension identity and bound assignment/enrollment are immutable';
    END IF;
    NEW.version := OLD.version + 1;
    NEW.updated_at := clock_timestamp();
  END IF;

  -- An extension only ever moves the deadline later than the assignment's own
  -- deadline, within the reviewed one-year bound. It may be shortened again
  -- (a correction) but never below the base deadline.
  IF NEW.new_due_at <= assignment_due THEN
    RAISE EXCEPTION 'An extension must fall after the assignment deadline';
  END IF;
  IF NEW.new_due_at > assignment_due + interval '366 days' THEN
    RAISE EXCEPTION 'An extension exceeds the reviewed one-year bound';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER extension_guard BEFORE INSERT OR UPDATE OR DELETE ON extension
  FOR EACH ROW EXECUTE FUNCTION extension_guard();

-- Column-level grants: the runtime role may never rewrite identity, the
-- publication marker path it does not own, or another slice's parameters.
GRANT SELECT, INSERT ON assignment TO aegis_api;
GRANT UPDATE (title, instructions_plaintext, due_at, due_time_zone, max_score,
  eligibility_version, results_published_at, updated_by) ON assignment TO aegis_api;
GRANT SELECT, INSERT ON extension TO aegis_api;
GRANT UPDATE (new_due_at, reason, changed_by) ON extension TO aegis_api;
