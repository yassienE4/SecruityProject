-- SRS M03-03: multi-stage grade approval with separation of duties.
--
-- Draft (marker) -> Confirmed (instructor sign-off) -> Approved (academic
-- manager or course coordinator, a different person from the student, the
-- marker and the confirmer) -> Published (immutable revision 1).
--
-- Corrections after publication already require an independently approved
-- amendment (#20), so this closes the one path where a single teaching person
-- could release a mark alone.

ALTER TABLE grade_draft ADD COLUMN approved_by uuid REFERENCES user_account(id) ON DELETE RESTRICT;
ALTER TABLE grade_draft ADD COLUMN approved_at timestamptz;
ALTER TABLE grade_draft ADD CONSTRAINT grade_draft_approval_pair
  CHECK ((approved_by IS NULL) = (approved_at IS NULL));
CREATE INDEX grade_draft_approver ON grade_draft(approved_by);

CREATE OR REPLACE FUNCTION grade_draft_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  approver_person uuid;
  current_version integer;
  current_max integer;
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
  SELECT eligibility_version, max_score
    INTO current_version, current_max
    FROM assignment WHERE id = NEW.assignment_id FOR SHARE;
  IF current_version IS NULL THEN
    RAISE EXCEPTION 'A grade draft must belong to an existing assignment';
  END IF;
  -- One student's published result closes that student's container only (F11).
  IF EXISTS (SELECT 1 FROM grade_publication WHERE grade_id = NEW.grade_id) THEN
    RAISE EXCEPTION 'A result has been published; ordinary grading is closed';
  END IF;

  -- The binding must be the revision the author actually saw. Any other value is
  -- a reinterpretation, which is exactly what this slice refuses.
  -- A classmate's event moves the counter without moving this student's floor.
  IF NEW.eligibility_version > current_version
    OR NEW.eligibility_version < eligibility_floor(NEW.assignment_id, NEW.enrollment_id) THEN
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
    IF NEW.approved_at IS NOT NULL OR NEW.approved_by IS NOT NULL THEN
      RAISE EXCEPTION 'A new grade draft cannot already be approved';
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

  -- SRS M03-03: an approval covers the exact confirmed content. A content change
  -- or a new (or withdrawn) confirmation withdraws it, exactly as a content
  -- change withdraws the confirmation above.
  IF ((NEW.score, NEW.feedback_plaintext, NEW.attempt_id, NEW.eligibility_version,
       NEW.maximum_score)
      IS DISTINCT FROM
      (OLD.score, OLD.feedback_plaintext, OLD.attempt_id, OLD.eligibility_version,
       OLD.maximum_score)
      OR (NEW.confirmed_at, NEW.confirmed_by)
         IS DISTINCT FROM (OLD.confirmed_at, OLD.confirmed_by))
    AND (NEW.approved_at, NEW.approved_by)
        IS NOT DISTINCT FROM (OLD.approved_at, OLD.approved_by) THEN
    NEW.approved_at := NULL;
    NEW.approved_by := NULL;
  END IF;

  IF NEW.approved_by IS NOT NULL
    AND (NEW.approved_at, NEW.approved_by)
        IS DISTINCT FROM (OLD.approved_at, OLD.approved_by) THEN
    -- An approval is its own write: it cannot ride along with a content or
    -- confirmation change, so what was approved is what was confirmed.
    IF (NEW.score, NEW.feedback_plaintext, NEW.attempt_id, NEW.eligibility_version,
        NEW.maximum_score, NEW.confirmed_at, NEW.confirmed_by)
      IS DISTINCT FROM
       (OLD.score, OLD.feedback_plaintext, OLD.attempt_id, OLD.eligibility_version,
        OLD.maximum_score, OLD.confirmed_at, OLD.confirmed_by) THEN
      RAISE EXCEPTION 'A grade approval cannot change the draft it approves';
    END IF;
    IF NEW.confirmed_at IS NULL THEN
      RAISE EXCEPTION 'A grade draft must be confirmed before it is approved';
    END IF;
    -- Separation of duties is person-level, so an alternate account of the
    -- student, the marker or the confirmer is refused on identity alone.
    SELECT person_id INTO approver_person FROM user_account WHERE id = NEW.approved_by;
    IF approver_person IS NULL
      OR approver_person = NEW.person_id
      OR approver_person IN (
        SELECT person_id FROM user_account WHERE id IN (NEW.created_by, NEW.confirmed_by)) THEN
      RAISE EXCEPTION 'A grade approval must be independent of the student, the marker and the confirmer';
    END IF;
  END IF;

  NEW.version := OLD.version + 1;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION grade_publication_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
  draft_approved timestamptz;
  previous_maximum integer;
  previous_version integer;
  amendment_status varchar(16);
  amendment_expected integer;
  amendment_resulting integer;
  amendment_attempt uuid;
  amendment_score integer;
  amendment_feedback varchar(4000);
  amendment_grade uuid;
  amendment_assignment uuid;
  amendment_enrollment uuid;
  amendment_person uuid;
  amendment_offering uuid;
BEGIN
  -- A published result is history. It is never rewritten and never erased; a
  -- correction is a new revision through the approved amendment flow.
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

  IF NEW.revision = 1 THEN
    -- The first revision is the ordinary publication of a confirmed draft. It is
    -- never an amendment.
    IF NEW.amendment_id IS NOT NULL THEN
      RAISE EXCEPTION 'The first published revision is not an amendment';
    END IF;

    -- The published value must be exactly the confirmed draft of this container:
    -- no invented mark, no silently different attempt, no new denominator.
    SELECT attempt_id, score, feedback_plaintext, maximum_score,
           eligibility_version, confirmed_at, approved_at
      INTO draft_attempt, draft_score, draft_feedback, draft_maximum,
           draft_version, draft_confirmed, draft_approved
      FROM grade_draft WHERE grade_id = NEW.grade_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'A published result requires a grade draft';
    END IF;
    IF draft_confirmed IS NULL THEN
      RAISE EXCEPTION 'A published result requires a reviewer-confirmed grade draft';
    END IF;
    -- SRS M03-03: Draft -> Confirmed -> Approved -> Published. The draft guard
    -- withdraws an approval whenever content or confirmation changes, so a
    -- surviving approval covers exactly the value being published.
    IF draft_approved IS NULL THEN
      RAISE EXCEPTION 'A published result requires an independently approved grade draft';
    END IF;
    IF draft_version < eligibility_floor(NEW.assignment_id, NEW.enrollment_id) THEN
      RAISE EXCEPTION 'A published result cannot bind a stale eligibility revision';
    END IF;
    IF (NEW.attempt_id, NEW.score, NEW.feedback_plaintext, NEW.maximum_score,
        NEW.eligibility_version)
      IS DISTINCT FROM
       (draft_attempt, draft_score, draft_feedback, draft_maximum, draft_version) THEN
      RAISE EXCEPTION 'A published result must be exactly its confirmed grade draft';
    END IF;
  ELSE
    -- A later revision exists only as the approved payload of an amendment to the
    -- revision immediately before it.
    IF NEW.amendment_id IS NULL THEN
      RAISE EXCEPTION 'A later published revision requires an approved amendment flow';
    END IF;

    SELECT publication.maximum_score, publication.eligibility_version
      INTO previous_maximum, previous_version
      FROM grade_publication publication
      WHERE publication.grade_id = NEW.grade_id
      AND publication.revision = NEW.revision - 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Published results are numbered in order';
    END IF;

    SELECT amendment.status, amendment.expected_revision,
           amendment.resulting_revision, amendment.attempt_id,
           amendment.proposed_score, amendment.proposed_feedback_plaintext,
           amendment.grade_id, amendment.assignment_id,
           amendment.enrollment_id, amendment.person_id, amendment.offering_id
      INTO amendment_status, amendment_expected, amendment_resulting,
           amendment_attempt, amendment_score, amendment_feedback,
           amendment_grade, amendment_assignment, amendment_enrollment,
           amendment_person, amendment_offering
      FROM grade_amendment amendment
      WHERE amendment.id = NEW.amendment_id;
    IF NOT FOUND OR amendment_status <> 'APPROVED' THEN
      RAISE EXCEPTION 'A later published revision requires an approved amendment flow';
    END IF;
    IF amendment_expected <> NEW.revision - 1
      OR amendment_resulting <> NEW.revision THEN
      RAISE EXCEPTION 'A published revision must be exactly the approved amendment revision';
    END IF;
    IF (amendment_grade, amendment_assignment, amendment_enrollment,
        amendment_person, amendment_offering)
      IS DISTINCT FROM
       (NEW.grade_id, NEW.assignment_id, NEW.enrollment_id, NEW.person_id,
        NEW.offering_id) THEN
      RAISE EXCEPTION 'A published revision must be the approved amendment container';
    END IF;
    IF (amendment_attempt, amendment_score, amendment_feedback)
      IS DISTINCT FROM (NEW.attempt_id, NEW.score, NEW.feedback_plaintext) THEN
      RAISE EXCEPTION 'A published revision must be exactly the approved amendment payload';
    END IF;
    -- The frozen denominator is carried forward, never re-opened: a correction is
    -- about the mark, not about `max_score`, `due_at` or an extension.
    IF NEW.maximum_score <> previous_maximum THEN
      RAISE EXCEPTION 'An amendment cannot change the frozen maximum score';
    END IF;
    IF NEW.eligibility_version < previous_version THEN
      RAISE EXCEPTION 'A published revision cannot bind an older eligibility revision than its predecessor';
    END IF;
  END IF;

  RETURN NEW;
END $$;

-- Column privilege for exactly the approval write; the guard decides who may.
GRANT UPDATE (approved_by, approved_at) ON grade_draft TO aegis_api;
