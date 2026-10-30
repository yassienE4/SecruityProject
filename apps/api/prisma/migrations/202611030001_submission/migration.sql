-- Submission attempts and deterministic eligible-attempt selection.
--
-- An attempt is the immutable join between one exact assignment, the exact
-- enrollment of the exact student in that same offering, and one private-file
-- receipt. Every part of that triple is a composite foreign key, so a wrong
-- offering, a wrong student of a real enrollment, or a receipt owned by somebody
-- else cannot be written even by a direct SQL writer.
--
-- Timeliness is NOT stored. It is decided from the trusted completed-upload
-- receipt instant (`private_file.received_at`, copied here and pinned by the
-- guard) compared with the student's *current* effective deadline
-- (`COALESCE(extension.new_due_at, assignment.due_at)`). Storing a derived
-- "timely" flag would go stale the moment an extension is recorded or corrected;
-- deriving it from immutable receipt time plus the current deadline keeps one
-- source of truth and makes a stored row from a racing flow impossible. See
-- docs/security/submissions-evidence.md.

-- Composite key target so an attempt can only reference a receipt that belongs
-- to the same offering and the same person as the attempt itself.
ALTER TABLE private_file
  ADD CONSTRAINT private_file_id_offering_owner UNIQUE (id, offering_id, owner_person_id);

CREATE TABLE submission_attempt (
  id uuid PRIMARY KEY,
  assignment_id uuid NOT NULL,
  enrollment_id uuid NOT NULL,
  -- Denormalized solely so the composite foreign keys can be checked against
  -- the same offering; the pair (assignment, enrollment) is what is bound.
  offering_id uuid NOT NULL,
  person_id uuid NOT NULL,
  private_file_id uuid NOT NULL,
  -- Dense, per-assignment, append-only sequence. Attempts are always inserted
  -- under the shared assignment row lock, so this is race-free and is the
  -- deterministic selection key (latest = highest).
  attempt_number integer NOT NULL CHECK (attempt_number > 0),
  -- The trusted completed-upload receipt instant. Not a client clock and not the
  -- upload start: it is copied from the private-file receipt committed by the
  -- same transaction and the guard refuses any other value.
  received_at timestamptz NOT NULL,
  created_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (assignment_id, offering_id)
    REFERENCES assignment(id, offering_id) ON DELETE RESTRICT,
  -- The exact enrollment of the exact student in the exact offering.
  FOREIGN KEY (enrollment_id, person_id, offering_id)
    REFERENCES enrollment(id, person_id, offering_id) ON DELETE RESTRICT,
  -- The exact receipt of the exact offering and the exact owner.
  FOREIGN KEY (private_file_id, offering_id, person_id)
    REFERENCES private_file(id, offering_id, owner_person_id) ON DELETE RESTRICT,
  UNIQUE (private_file_id),
  UNIQUE (assignment_id, attempt_number)
);
CREATE INDEX submission_attempt_assignment ON submission_attempt(assignment_id, attempt_number DESC);
CREATE INDEX submission_attempt_student ON submission_attempt(assignment_id, person_id, attempt_number DESC);

CREATE FUNCTION submission_attempt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  file_received timestamptz;
  offering_state "OfferingStatus";
  published_at timestamptz;
  assignment_offering uuid;
  author_person uuid;
  next_number integer;
BEGIN
  -- Attempt history is immutable: a receipt is never rewritten, renumbered or
  -- erased, so "the latest eligible clean attempt" can always be recomputed.
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Submission attempt history cannot be deleted';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    -- Recompute the eligibility revision for this assignment and stop: nothing
    -- about the attempt itself may change.
    PERFORM 1 FROM assignment WHERE id = NEW.assignment_id FOR UPDATE;
    IF (NEW.id, NEW.assignment_id, NEW.enrollment_id, NEW.offering_id,
        NEW.person_id, NEW.private_file_id, NEW.attempt_number, NEW.received_at,
        NEW.created_by, NEW.created_at)
      IS DISTINCT FROM
       (OLD.id, OLD.assignment_id, OLD.enrollment_id, OLD.offering_id,
        OLD.person_id, OLD.private_file_id, OLD.attempt_number, OLD.received_at,
        OLD.created_by, OLD.created_at) THEN
      RAISE EXCEPTION 'Submission attempt identity and receipt are immutable';
    END IF;
    NEW.version := OLD.version + 1;
    RETURN NEW;
  END IF;

  SELECT received_at INTO file_received FROM private_file
    WHERE id = NEW.private_file_id AND deleted_at IS NULL;
  IF file_received IS NULL THEN
    RAISE EXCEPTION 'A submission attempt requires a live private-file receipt';
  END IF;
  -- One authority for timeliness: the receipt instant of the completed upload.
  -- A writer cannot backdate or forward-date an attempt past the deadline.
  IF NEW.received_at IS DISTINCT FROM file_received THEN
    RAISE EXCEPTION 'Attempt receipt time must be the completed-upload receipt time';
  END IF;

  -- The assignment row is the one serialization point. Taking it here means even
  -- a direct SQL writer (not only the service) serializes the attempt number
  -- against a concurrent receipt, extension or publication, and reads the
  -- publication state under that same lock.
  SELECT offering_id, results_published_at
    INTO assignment_offering, published_at
    FROM assignment WHERE id = NEW.assignment_id FOR UPDATE;
  IF assignment_offering IS NULL THEN
    RAISE EXCEPTION 'A submission attempt must belong to an existing assignment';
  END IF;
  IF assignment_offering <> NEW.offering_id THEN
    RAISE EXCEPTION 'A submission attempt must belong to its assignment''s offering';
  END IF;
  -- Once a result exists the deadline and the denominator are frozen, so a new
  -- attempt would silently reinterpret a published result. #19 sets this marker
  -- under the same lock.
  IF published_at IS NOT NULL THEN
    RAISE EXCEPTION 'Submissions cannot be accepted after the first publication';
  END IF;

  SELECT status INTO offering_state FROM offering WHERE id = NEW.offering_id;
  IF offering_state IS NULL THEN
    RAISE EXCEPTION 'A submission attempt must belong to an existing offering';
  END IF;
  IF offering_state = 'ARCHIVED' THEN
    RAISE EXCEPTION 'Archived offerings accept no submissions';
  END IF;

  -- The author is the student themselves, never staff acting on their behalf.
  SELECT person_id INTO author_person FROM user_account WHERE id = NEW.created_by;
  IF author_person IS DISTINCT FROM NEW.person_id THEN
    RAISE EXCEPTION 'A submission attempt is created by the student who owns it';
  END IF;

  -- Append-only numbering under the assignment lock: no gaps, no reordering.
  SELECT COALESCE(MAX(attempt_number), 0) INTO next_number
    FROM submission_attempt WHERE assignment_id = NEW.assignment_id;
  IF NEW.attempt_number <> next_number + 1 THEN
    RAISE EXCEPTION 'Submission attempt numbers are assigned in order';
  END IF;
  IF NEW.version <> 0 THEN
    RAISE EXCEPTION 'A new submission attempt starts at version 0';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER submission_attempt_guard
  BEFORE INSERT OR UPDATE OR DELETE ON submission_attempt
  FOR EACH ROW EXECUTE FUNCTION submission_attempt_guard();

-- Scanning joins the one shared lock/version protocol: a verdict that can change
-- which attempt is selected, and therefore whether publication is still held,
-- takes the same assignment row lock and advances the same eligibility revision.
GRANT SELECT, INSERT ON submission_attempt TO aegis_api;
GRANT SELECT ON submission_attempt TO aegis_worker;
GRANT SELECT ON private_file TO aegis_worker;
GRANT SELECT ON assignment TO aegis_worker;
GRANT SELECT ON offering TO aegis_worker;
GRANT UPDATE (eligibility_version) ON assignment TO aegis_worker;
