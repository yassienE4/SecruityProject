-- Fixes for the adversarial authorization audit of 17 November 2026 (#44).
-- See docs/security/authorization-audit-evidence.md.

-- ---------------------------------------------------------------------------
-- F11/F13: eligibility is attributed to the student it concerns.
-- ---------------------------------------------------------------------------
--
-- `assignment.eligibility_version` stays the one monotonic counter. What changes
-- is which advances make a draft stale: an assignment-wide event (deadline,
-- denominator, or any advance nobody attributed) raises `shared_eligibility_version`;
-- an event about one student (attempt, scan verdict, extension, publication)
-- raises that student's own row. A draft is current while it was bound at or
-- above its student's floor.
ALTER TABLE assignment
  ADD COLUMN shared_eligibility_version integer NOT NULL DEFAULT 0
    CHECK (shared_eligibility_version >= 0),
  -- Write-only attribution for the UPDATE that advances the counter. The guard
  -- consumes it, so the stored value is always NULL.
  ADD COLUMN eligibility_subject uuid CHECK (eligibility_subject IS NULL);

-- Existing advances were never attributed, so they stay assignment-wide.
ALTER TABLE assignment DISABLE TRIGGER assignment_guard;
UPDATE assignment SET shared_eligibility_version = eligibility_version;
ALTER TABLE assignment ENABLE TRIGGER assignment_guard;

CREATE TABLE student_eligibility (
  assignment_id uuid NOT NULL,
  enrollment_id uuid NOT NULL,
  offering_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  PRIMARY KEY (assignment_id, enrollment_id),
  FOREIGN KEY (assignment_id, offering_id)
    REFERENCES assignment(id, offering_id) ON DELETE RESTRICT,
  FOREIGN KEY (enrollment_id, offering_id)
    REFERENCES enrollment(id, offering_id) ON DELETE RESTRICT
);

CREATE FUNCTION eligibility_floor(p_assignment uuid, p_enrollment uuid) RETURNS integer
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT GREATEST(
    assignment.shared_eligibility_version,
    COALESCE((SELECT student.version FROM student_eligibility student
      WHERE student.assignment_id = p_assignment
      AND student.enrollment_id = p_enrollment), 0))
  FROM assignment WHERE assignment.id = p_assignment
$$;

-- The guard writes the per-student floor as its owner, so no runtime role can
-- lower or forge one.
CREATE OR REPLACE FUNCTION assignment_guard() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public AS $$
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
    NEW.shared_eligibility_version := 0;
    NEW.eligibility_subject := NULL;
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

  -- Attribute the advance. Only a caller that names the one enrollment an event
  -- belongs to keeps it from reaching classmates; an unattributed advance is
  -- assignment-wide, so a forgotten attribution makes drafts stale rather than
  -- leaving a stale draft looking current. Setting the publication marker changes
  -- nobody's attempt selection, so it is the one advance attributed to no one.
  NEW.shared_eligibility_version := OLD.shared_eligibility_version;
  IF NEW.eligibility_version > OLD.eligibility_version THEN
    IF NEW.due_at IS DISTINCT FROM OLD.due_at
      OR NEW.max_score IS DISTINCT FROM OLD.max_score THEN
      NEW.shared_eligibility_version := NEW.eligibility_version;
    ELSIF NEW.eligibility_subject IS NOT NULL THEN
      INSERT INTO student_eligibility(assignment_id, enrollment_id, offering_id, version)
        VALUES (NEW.id, NEW.eligibility_subject, NEW.offering_id, NEW.eligibility_version)
        ON CONFLICT (assignment_id, enrollment_id) DO UPDATE SET version = EXCLUDED.version;
    ELSIF NOT (OLD.results_published_at IS NULL AND NEW.results_published_at IS NOT NULL) THEN
      NEW.shared_eligibility_version := NEW.eligibility_version;
    END IF;
  END IF;
  NEW.eligibility_subject := NULL;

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

GRANT SELECT ON student_eligibility TO aegis_api, aegis_worker;
GRANT UPDATE (eligibility_subject) ON assignment TO aegis_api, aegis_worker;

CREATE OR REPLACE FUNCTION submission_attempt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  file_received timestamptz;
  offering_state "OfferingStatus";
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
  SELECT offering_id
    INTO assignment_offering
    FROM assignment WHERE id = NEW.assignment_id FOR UPDATE;
  IF assignment_offering IS NULL THEN
    RAISE EXCEPTION 'A submission attempt must belong to an existing assignment';
  END IF;
  IF assignment_offering <> NEW.offering_id THEN
    RAISE EXCEPTION 'A submission attempt must belong to its assignment''s offering';
  END IF;
  -- Once this student has a result, a new attempt would silently reinterpret it.
  -- A classmate's result closes nothing for them (F11).
  IF EXISTS (SELECT 1 FROM grade_publication
    WHERE assignment_id = NEW.assignment_id AND enrollment_id = NEW.enrollment_id) THEN
    RAISE EXCEPTION 'Submissions cannot be accepted after the first publication';
  END IF;

  PERFORM 1 FROM private_file WHERE id = NEW.private_file_id FOR KEY SHARE;
  IF EXISTS (SELECT 1 FROM material WHERE file_id = NEW.private_file_id) THEN
    RAISE EXCEPTION 'A course material cannot be submitted as an attempt';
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

CREATE OR REPLACE FUNCTION grade_draft_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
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

-- ---------------------------------------------------------------------------
-- F3: a receipt is a submission or a material, never both.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION material_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
    -- A student's submission is never teaching content (F3). Locking the receipt
    -- serialises this against a concurrent attempt, whose foreign key locks it too.
    PERFORM 1 FROM private_file WHERE id = NEW.file_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM submission_attempt WHERE private_file_id = NEW.file_id) THEN
      RAISE EXCEPTION 'A submission cannot back a course material';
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
      -- A draft made before this rule existed is refused here instead.
      IF EXISTS (SELECT 1 FROM submission_attempt WHERE private_file_id = NEW.file_id) THEN
        RAISE EXCEPTION 'A submission cannot back a course material';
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

-- F20: the janitor must see which receipts are academic records.
GRANT SELECT (file_id) ON material TO aegis_worker;

-- ---------------------------------------------------------------------------
-- F8: accounts already in a recovery hold lose the pre-recovery password too.
-- ---------------------------------------------------------------------------
UPDATE user_account account SET password_hash = NULL
WHERE account.status = 'RECOVERY_HOLD' AND (
  SELECT request.status FROM recovery_request request
  WHERE request.user_id = account.id ORDER BY request.requested_at DESC LIMIT 1
) IN ('APPROVED', 'EXPIRED');

-- ---------------------------------------------------------------------------
-- F19: registering an evaluator is not the recording officer's decision.
-- ---------------------------------------------------------------------------
--
-- The application may start the 30-day clock of a profile somebody else
-- registered. It can no longer turn an arbitrary account into an evaluator.
REVOKE INSERT ON evaluator_profile FROM aegis_api;

-- The sweep's claim and the closure it stands for, as one step: neither runtime
-- role can mark a profile removed while leaving its access open.
CREATE FUNCTION retention_remove_profile(p_user uuid, p_instant timestamptz)
RETURNS boolean LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE evaluator_profile SET removed_at = p_instant
    WHERE user_id = p_user AND removed_at IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM retention_close_profile(p_user);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION retention_remove_profile(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION retention_remove_profile(uuid, timestamptz)
  TO aegis_api, aegis_worker;
REVOKE UPDATE (removed_at) ON evaluator_profile FROM aegis_worker;

-- ---------------------------------------------------------------------------
-- F21/F22: the retention clock and the reclaim statements.
-- ---------------------------------------------------------------------------
--
-- The injected instant exists so a boundary can be proved deterministically. A
-- runtime identity may only move it *backwards*, which retains more. Only the
-- schema owner, who could drop the guard anyway, may move it forwards.
CREATE OR REPLACE FUNCTION retention_clock() RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN injected.instant IS NULL THEN clock_timestamp()
    WHEN session_user = (SELECT pg_get_userbyid(class.relowner) FROM pg_class class
      WHERE class.oid = 'public.audit_event'::regclass) THEN injected.instant
    ELSE LEAST(injected.instant, clock_timestamp())
  END
  FROM (SELECT NULLIF(current_setting('aegis.retention_now', true), '')::timestamptz
    AS instant) injected
$$;

-- Bounded reclaim, as the owner. Neither runtime role holds DELETE on audit or
-- access-log rows any more, and the API needs no second database identity to
-- offer the operator-triggered sweep. A caller may lengthen a period for one run
-- but never shorten the configured one.
CREATE FUNCTION retention_expire(p_kind text, p_days integer, p_batch integer)
RETURNS integer LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  removed integer;
  cutoff timestamptz;
  bounded integer := LEAST(GREATEST(p_batch, 0), 10000);
BEGIN
  cutoff := retention_clock()
    - make_interval(days => GREATEST(p_days, retention_days(p_kind)));
  IF p_kind = 'access-log' THEN
    DELETE FROM access_log WHERE id IN (
      SELECT id FROM access_log WHERE created_at <= cutoff
      ORDER BY created_at LIMIT bounded);
  ELSIF p_kind = 'audit-event' THEN
    DELETE FROM audit_event WHERE id IN (
      SELECT id FROM audit_event WHERE created_at <= cutoff
      ORDER BY created_at LIMIT bounded);
  ELSIF p_kind = 'transient' THEN
    DELETE FROM action_token WHERE id IN (
      SELECT token.id FROM action_token token WHERE token.expires_at <= cutoff
      AND NOT EXISTS (SELECT 1 FROM notification WHERE notification.token_id = token.id)
      ORDER BY token.expires_at LIMIT bounded);
  ELSE
    RAISE EXCEPTION 'Retention kind % is not reclaimable', p_kind;
  END IF;
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END $$;

-- An expired session row authorizes nothing, so it has no period of its own.
CREATE FUNCTION retention_expire_sessions(p_batch integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE removed integer;
BEGIN
  DELETE FROM session WHERE sid IN (
    SELECT sid FROM session WHERE expire < clock_timestamp()
    ORDER BY expire LIMIT LEAST(GREATEST(p_batch, 0), 10000));
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END $$;

REVOKE ALL ON FUNCTION retention_expire(text, integer, integer),
  retention_expire_sessions(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION retention_expire(text, integer, integer),
  retention_expire_sessions(integer) TO aegis_api, aegis_worker;
REVOKE DELETE ON audit_event, access_log, action_token FROM aegis_worker;

ALTER TABLE retention_reconciliation DROP CONSTRAINT retention_reconciliation_kind_check;
ALTER TABLE retention_reconciliation ADD CONSTRAINT retention_reconciliation_kind_check
  CHECK (kind IN (
    'PROFILE_CLOSED', 'ACCESS_LOG_EXPIRED', 'AUDIT_EXPIRED', 'ACTION_TOKEN_EXPIRED',
    'DELIVERY_SECRET_ERASED', 'PRIVATE_FILE_ERASED', 'SESSION_EXPIRED',
    'RETENTION_SWEEP'));
