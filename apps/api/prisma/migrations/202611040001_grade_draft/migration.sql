-- Grade drafts and staff feedback.
--
-- A draft is the mutable authored state for one student's assessment of one
-- assignment. It is deliberately *not* a grade: nothing here is published, no
-- student route reads it, and the immutable revision that #19 publishes is a
-- separate table added then. What this slice establishes is the binding and the
-- invalidation rule:
--
--   * `grade` is the stable container for exactly one
--     (assignment, enrollment) pair, joined to both by composite foreign keys so
--     a wrong student or a wrong assignment cannot be written even directly.
--   * `grade_draft` binds one exact `submission_attempt` AND the
--     `eligibility_version` plus `maximum_score` that were read under the shared
--     assignment row lock. Staleness is **derived** by comparing those two stored
--     revisions with the assignment's current values; there is no stored "stale"
--     flag that could drift from the facts, exactly as timeliness is derived in
--     `submission_attempt`.
--   * The guards below refuse, at the SQL boundary, a draft that is out of range
--     for the current maximum, bound to a non-clean attempt, or written after the
--     first publication — so an out-of-contract service is not the only defence.

-- Composite key target so a draft can only reference an attempt that belongs to
-- the same assignment, the same enrollment and the same person as the grade.
ALTER TABLE submission_attempt
  ADD CONSTRAINT submission_attempt_grade_identity
  UNIQUE (id, assignment_id, enrollment_id, person_id);

-- One assessment container per exact student and exact assignment. The
-- denormalized offering/person columns exist only so the two composite foreign
-- keys can be checked against the same offering; the bound pair is
-- (assignment, enrollment).
CREATE TABLE grade (
  id uuid PRIMARY KEY,
  assignment_id uuid NOT NULL,
  enrollment_id uuid NOT NULL,
  offering_id uuid NOT NULL,
  person_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (assignment_id, offering_id)
    REFERENCES assignment(id, offering_id) ON DELETE RESTRICT,
  FOREIGN KEY (enrollment_id, person_id, offering_id)
    REFERENCES enrollment(id, person_id, offering_id) ON DELETE RESTRICT,
  -- One grade per exact student and assignment: a second row would be a second
  -- competing result for the same work.
  UNIQUE (assignment_id, enrollment_id),
  -- Key target for the draft's composite reference.
  UNIQUE (id, assignment_id, enrollment_id, person_id)
);
CREATE INDEX grade_assignment ON grade(assignment_id, person_id);
CREATE INDEX grade_enrollment ON grade(enrollment_id);

CREATE FUNCTION grade_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Grade history cannot be deleted';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.version <> 0 THEN
      RAISE EXCEPTION 'A new grade starts at version 0';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.assignment_id, NEW.enrollment_id, NEW.offering_id, NEW.person_id, NEW.created_at)
    IS DISTINCT FROM
     (OLD.id, OLD.assignment_id, OLD.enrollment_id, OLD.offering_id, OLD.person_id, OLD.created_at) THEN
    RAISE EXCEPTION 'Grade identity and binding are immutable';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER grade_guard BEFORE INSERT OR UPDATE OR DELETE ON grade
  FOR EACH ROW EXECUTE FUNCTION grade_guard();

-- The mutable draft. `eligibility_version` and `maximum_score` are the values the
-- author actually read under the assignment row lock, not values re-derived
-- later: that is what makes a stale draft detectable instead of silently
-- reinterpreted.
CREATE TABLE grade_draft (
  id uuid PRIMARY KEY,
  grade_id uuid NOT NULL UNIQUE,
  assignment_id uuid NOT NULL,
  enrollment_id uuid NOT NULL,
  offering_id uuid NOT NULL,
  person_id uuid NOT NULL,
  -- The exact attempt that was graded. Never "the current best attempt": a
  -- revalidation must name its attempt explicitly.
  attempt_id uuid NOT NULL,
  score integer NOT NULL CHECK (score >= 0 AND score <= 10000),
  feedback_plaintext varchar(4000) NOT NULL DEFAULT '',
  -- The shared eligibility revision this draft was authored against.
  eligibility_version integer NOT NULL CHECK (eligibility_version >= 0),
  -- The denominator read under the same lock, so a pre-publication maximum-score
  -- change is detectable without guessing.
  maximum_score integer NOT NULL CHECK (maximum_score BETWEEN 1 AND 10000),
  -- Reviewer sign-off over this exact content and binding. It is *not*
  -- publication (#19 owns publishing an immutable revision); it is the narrow
  -- action that distinguishes an instructor from a drafting TA, and it is cleared
  -- by any later content or binding change so it can never be attached to a mark
  -- it was not given for.
  confirmed_by uuid REFERENCES user_account(id) ON DELETE RESTRICT,
  confirmed_at timestamptz,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL)),
  FOREIGN KEY (grade_id, assignment_id, enrollment_id, person_id)
    REFERENCES grade(id, assignment_id, enrollment_id, person_id) ON DELETE RESTRICT,
  -- The exact attempt of the exact assignment, enrollment and person this grade
  -- is for. A same-offering wrong-student or wrong-assignment draft is refused by
  -- the database, not only by a service comparison.
  FOREIGN KEY (attempt_id, assignment_id, enrollment_id, person_id)
    REFERENCES submission_attempt(id, assignment_id, enrollment_id, person_id) ON DELETE RESTRICT
);
CREATE INDEX grade_draft_assignment ON grade_draft(assignment_id, person_id);
CREATE INDEX grade_draft_author ON grade_draft(created_by);
CREATE INDEX grade_draft_attempt ON grade_draft(attempt_id);

CREATE FUNCTION grade_draft_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  current_version integer;
  current_max integer;
  published_at timestamptz;
  attempt_state "PrivateFileStatus";
  attempt_assignment uuid;
  attempt_enrollment uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Grade draft history cannot be deleted';
  END IF;

  -- Share-lock the assignment row, exactly as `extension_guard` does, so even a
  -- direct SQL writer serializes against a flow that holds it FOR UPDATE
  -- (a maximum-score change, a new attempt, a scan verdict, publication in #19).
  SELECT eligibility_version, max_score, results_published_at
    INTO current_version, current_max, published_at
    FROM assignment WHERE id = NEW.assignment_id FOR SHARE;
  IF current_version IS NULL THEN
    RAISE EXCEPTION 'A grade draft must belong to an existing assignment';
  END IF;
  IF published_at IS NOT NULL THEN
    RAISE EXCEPTION 'A result has been published; ordinary grading is closed';
  END IF;

  -- The binding must be the revision the author actually saw. Any other value is
  -- a reinterpretation, which is exactly what this slice refuses.
  IF NEW.eligibility_version <> current_version THEN
    RAISE EXCEPTION 'A grade draft is bound to the current eligibility revision';
  END IF;
  IF NEW.maximum_score <> current_max THEN
    RAISE EXCEPTION 'A grade draft is bound to the current maximum score';
  END IF;
  IF NEW.score > current_max THEN
    RAISE EXCEPTION 'A grade draft score is outside the maximum score';
  END IF;

  SELECT file.status, attempt.assignment_id, attempt.enrollment_id
    INTO attempt_state, attempt_assignment, attempt_enrollment
    FROM submission_attempt attempt
    JOIN private_file file ON file.id = attempt.private_file_id
    WHERE attempt.id = NEW.attempt_id AND file.deleted_at IS NULL;
  IF attempt_state IS NULL THEN
    RAISE EXCEPTION 'A grade draft requires a live submission attempt';
  END IF;
  IF attempt_state <> 'CLEAN' THEN
    RAISE EXCEPTION 'A grade draft requires a clean submission attempt';
  END IF;
  -- Belt and braces beside the composite foreign key: the row must be the very
  -- attempt of this assignment and this enrollment.
  IF attempt_assignment <> NEW.assignment_id OR attempt_enrollment <> NEW.enrollment_id THEN
    RAISE EXCEPTION 'A grade draft must grade its own assignment attempt';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.version <> 0 THEN
      RAISE EXCEPTION 'A new grade draft starts at version 0';
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.grade_id, NEW.assignment_id, NEW.enrollment_id, NEW.offering_id,
      NEW.person_id, NEW.created_by, NEW.created_at)
    IS DISTINCT FROM
     (OLD.id, OLD.grade_id, OLD.assignment_id, OLD.enrollment_id, OLD.offering_id,
      OLD.person_id, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'Grade draft identity and bound grade are immutable';
  END IF;

  -- A reviewer's sign-off covers the exact content and binding it was given for.
  -- Any change to either withdraws it, so a later publication can never attach an
  -- old confirmation to a changed mark.
  IF (NEW.score, NEW.feedback_plaintext, NEW.attempt_id, NEW.eligibility_version,
      NEW.maximum_score)
    IS DISTINCT FROM
     (OLD.score, OLD.feedback_plaintext, OLD.attempt_id, OLD.eligibility_version,
      OLD.maximum_score)
    AND NEW.confirmed_at IS NOT DISTINCT FROM OLD.confirmed_at THEN
    NEW.confirmed_at := NULL;
    NEW.confirmed_by := NULL;
  END IF;

  NEW.version := OLD.version + 1;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER grade_draft_guard BEFORE INSERT OR UPDATE OR DELETE ON grade_draft
  FOR EACH ROW EXECUTE FUNCTION grade_draft_guard();

-- The runtime role may author drafts but cannot rewrite identity and cannot erase
-- history. A later slice that needs to advance the grade container (#19's
-- publication and revisions) adds exactly the column privileges it needs.
GRANT SELECT, INSERT ON grade TO aegis_api;
GRANT SELECT, INSERT ON grade_draft TO aegis_api;
GRANT UPDATE (score, feedback_plaintext, attempt_id, eligibility_version,
  maximum_score, confirmed_by, confirmed_at, version) ON grade_draft TO aegis_api;
