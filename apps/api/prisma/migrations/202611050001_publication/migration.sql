-- Published grade results: the immutable, student-visible revision history.
--
-- A `grade_draft` (#18) is *authored* state. This table is the committed result:
-- one row per published revision of one grade container, append-only. It is the
-- only table a student-facing route reads, so "a student sees their own released
-- result and never a draft" is a property of the schema rather than of a query
-- convention.
--
-- Immutability is enforced here, not only in the service:
--
--   * `grade_publication_guard` refuses every UPDATE and DELETE outright, so a
--     published value can never be rewritten in place.
--   * Revisions are a dense, per-container sequence and only revision 1 is
--     reachable in this slice. A later revision is an approved amendment/re-
--     assessment decision and belongs to #20; refusing it now means this table
--     cannot be used to smuggle in a silent regrade.
--   * The published value must be *exactly* a reviewer-confirmed draft of the
--     same container: same attempt, same score, same plain-text feedback, same
--     frozen denominator, same eligibility revision. An invented mark, a
--     different attempt and a re-scaled denominator are all refused at the SQL
--     boundary, so "publish the draft you saw or nothing" is a database rule.
--   * The assignment's `results_published_at` must already be set, and the
--     published denominator must equal the frozen `assignment.max_score`, so a
--     result cannot be released against a denominator that is still moving.

CREATE TABLE grade_publication (
  id uuid PRIMARY KEY,
  grade_id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  enrollment_id uuid NOT NULL,
  person_id uuid NOT NULL,
  offering_id uuid NOT NULL,
  -- The one attempt this result is bound to. Never re-selected later.
  attempt_id uuid NOT NULL,
  -- Dense, per-container revision sequence. Revision 1 is this slice's first
  -- publication; a later number is an approved amendment (#20).
  revision integer NOT NULL CHECK (revision > 0),
  score integer NOT NULL CHECK (score >= 0 AND score <= 10000),
  feedback_plaintext varchar(4000) NOT NULL DEFAULT '',
  -- The frozen denominator the mark is out of, copied from the assignment at the
  -- instant of publication.
  maximum_score integer NOT NULL CHECK (maximum_score BETWEEN 1 AND 10000),
  -- The shared eligibility revision the publication was decided under.
  eligibility_version integer NOT NULL CHECK (eligibility_version >= 0),
  published_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Exactly one published revision per number per container.
  UNIQUE (grade_id, revision),
  -- The container this result belongs to...
  FOREIGN KEY (grade_id, assignment_id, enrollment_id, person_id)
    REFERENCES grade(id, assignment_id, enrollment_id, person_id) ON DELETE RESTRICT,
  -- ...and the exact attempt of the same assignment, enrollment and person. A
  -- wrong student or a sibling-assignment attempt cannot be published even by a
  -- direct SQL writer, because the composite key does not resolve.
  FOREIGN KEY (attempt_id, assignment_id, enrollment_id, person_id)
    REFERENCES submission_attempt(id, assignment_id, enrollment_id, person_id) ON DELETE RESTRICT,
  -- The offering half, so a row can never pair an assignment with somebody
  -- else's delivery.
  FOREIGN KEY (assignment_id, offering_id)
    REFERENCES assignment(id, offering_id) ON DELETE RESTRICT,
  FOREIGN KEY (enrollment_id, person_id, offering_id)
    REFERENCES enrollment(id, person_id, offering_id) ON DELETE RESTRICT
);
-- The student read: exactly this person's published revisions, newest first.
CREATE INDEX grade_publication_person ON grade_publication(person_id, published_at DESC);
CREATE INDEX grade_publication_assignment ON grade_publication(assignment_id, published_at DESC);
CREATE INDEX grade_publication_attempt ON grade_publication(attempt_id);

CREATE FUNCTION grade_publication_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  published_at timestamptz;
  current_max integer;
  current_version integer;
  next_revision integer;
  draft_attempt uuid;
  draft_score integer;
  draft_feedback varchar(4000);
  draft_maximum integer;
  draft_version integer;
  draft_confirmed timestamptz;
BEGIN
  -- A published result is history. It is never rewritten and never erased; a
  -- correction is a new revision through the approved amendment flow (#20).
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Published results are immutable';
  END IF;

  -- Share-lock the assignment exactly as `grade_draft_guard` and
  -- `extension_guard` do, so even a direct SQL writer serializes against a
  -- maximum-score change, a new attempt, a scan verdict or a publication.
  SELECT results_published_at, max_score, eligibility_version
    INTO published_at, current_max, current_version
    FROM assignment WHERE id = NEW.assignment_id FOR SHARE;
  IF current_max IS NULL THEN
    RAISE EXCEPTION 'A published result must belong to an existing assignment';
  END IF;
  IF published_at IS NULL THEN
    RAISE EXCEPTION 'A result cannot be published before the first-publication marker';
  END IF;
  -- The denominator is frozen at first publication, so a published result must
  -- be out of the frozen one. A re-scaled mark is refused rather than recorded.
  IF NEW.maximum_score <> current_max THEN
    RAISE EXCEPTION 'A published result must use the frozen maximum score';
  END IF;
  IF NEW.score > NEW.maximum_score THEN
    RAISE EXCEPTION 'A published result score is outside the maximum score';
  END IF;
  IF NEW.eligibility_version > current_version THEN
    RAISE EXCEPTION 'A published result cannot bind a future eligibility revision';
  END IF;

  SELECT COALESCE(MAX(revision), 0) INTO next_revision
    FROM grade_publication WHERE grade_id = NEW.grade_id;
  IF NEW.revision <> next_revision + 1 THEN
    RAISE EXCEPTION 'Published results are numbered in order';
  END IF;
  IF NEW.revision <> 1 THEN
    RAISE EXCEPTION 'A later published revision requires an approved amendment flow';
  END IF;

  -- The published value must be exactly the confirmed draft of this container:
  -- no invented mark, no silently different attempt, no new denominator.
  SELECT attempt_id, score, feedback_plaintext, maximum_score,
         eligibility_version, confirmed_at
    INTO draft_attempt, draft_score, draft_feedback, draft_maximum,
         draft_version, draft_confirmed
    FROM grade_draft WHERE grade_id = NEW.grade_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A published result requires a grade draft';
  END IF;
  IF draft_confirmed IS NULL THEN
    RAISE EXCEPTION 'A published result requires a reviewer-confirmed grade draft';
  END IF;
  IF (NEW.attempt_id, NEW.score, NEW.feedback_plaintext, NEW.maximum_score,
      NEW.eligibility_version)
    IS DISTINCT FROM
     (draft_attempt, draft_score, draft_feedback, draft_maximum, draft_version) THEN
    RAISE EXCEPTION 'A published result must be exactly its confirmed grade draft';
  END IF;

  RETURN NEW;
END $$;
CREATE TRIGGER grade_publication_guard BEFORE INSERT OR UPDATE OR DELETE ON grade_publication
  FOR EACH ROW EXECUTE FUNCTION grade_publication_guard();

-- The runtime role may append a published revision and read the released
-- history. It cannot rewrite one, cannot delete one, and holds no UPDATE grant
-- at all (so a direct UPDATE is refused by the privilege system as well).
GRANT SELECT, INSERT ON grade_publication TO aegis_api;
