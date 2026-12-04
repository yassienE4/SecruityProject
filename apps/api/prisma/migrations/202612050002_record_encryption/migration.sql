-- SRS M07-02: column-level encryption of grade feedback and correction reasons.
--
-- The application now stores these columns as AES-256-GCM envelopes
-- (`aegis-rec:v1:<keyVersion>:<base64>`, see src/record-crypto.ts) under the
-- dedicated `record` key purpose. Ciphertext is longer than the plain-text
-- limits the columns used to enforce, so the columns become `text` and the
-- plain-text length limits stay where they are actually checked: the strict Zod
-- schemas at the HTTP boundary. Column names keep the historical `_plaintext`
-- suffix to avoid rewriting every guard; the comments below record the change.
--
-- Rows written earlier remain plain text. Published revisions are immutable,
-- so they are not rewritten; the application reads both forms.

ALTER TABLE grade_draft ALTER COLUMN feedback_plaintext TYPE text;
ALTER TABLE grade_publication ALTER COLUMN feedback_plaintext TYPE text;
ALTER TABLE grade_amendment ALTER COLUMN proposed_feedback_plaintext TYPE text;
ALTER TABLE grade_amendment ALTER COLUMN reason TYPE text;
ALTER TABLE grade_amendment DROP CONSTRAINT IF EXISTS grade_amendment_reason_check;
-- Still refuse an empty or trivially short reason; an envelope is always longer.
ALTER TABLE grade_amendment ADD CONSTRAINT grade_amendment_reason_check
  CHECK (length(btrim(reason)) >= 10);

COMMENT ON COLUMN grade_draft.feedback_plaintext IS
  'Since SRS M07-02: AES-256-GCM envelope (record key, AAD = grade id); legacy rows plain text.';
COMMENT ON COLUMN grade_publication.feedback_plaintext IS
  'Since SRS M07-02: AES-256-GCM envelope copied byte for byte from the approved draft or amendment.';
COMMENT ON COLUMN grade_amendment.proposed_feedback_plaintext IS
  'Since SRS M07-02: AES-256-GCM envelope (record key, AAD = grade id).';
COMMENT ON COLUMN grade_amendment.reason IS
  'Since SRS M07-02: AES-256-GCM envelope (record key, field amendment-reason, AAD = grade id).';

CREATE OR REPLACE FUNCTION grade_amendment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  previous_revision integer;
  previous_attempt uuid;
  previous_score integer;
  previous_feedback text;
  previous_maximum integer;
  attempt_state "PrivateFileStatus";
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Grade amendment history cannot be deleted';
  END IF;

  -- Share-lock the assignment exactly as `grade_publication_guard`,
  -- `grade_draft_guard` and `extension_guard` do, so a direct SQL writer
  -- serializes against a publication, an amendment decision, a maximum-score
  -- change, a new attempt or a scan verdict.
  PERFORM assignment.id FROM assignment
    WHERE assignment.id = NEW.assignment_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A grade amendment must belong to an existing assignment';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' OR NEW.version <> 0
      OR NEW.decided_by IS NOT NULL OR NEW.decided_at IS NOT NULL
      OR NEW.resulting_revision IS NOT NULL THEN
      RAISE EXCEPTION 'A new grade amendment starts pending and undecided';
    END IF;
    IF NEW.expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'A grade amendment must not be born expired';
    END IF;

    -- The request must name a revision that was actually published for this
    -- container, and it must be the latest one: an amendment corrects the
    -- current mark, never a superseded one.
    SELECT publication.revision, publication.attempt_id, publication.score,
           publication.feedback_plaintext, publication.maximum_score
      INTO previous_revision, previous_attempt, previous_score,
           previous_feedback, previous_maximum
      FROM grade_publication publication
      WHERE publication.grade_id = NEW.grade_id
      AND publication.revision = NEW.expected_revision;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'A grade amendment must correct a published revision';
    END IF;
    IF EXISTS (
      SELECT 1 FROM grade_publication newer
      WHERE newer.grade_id = NEW.grade_id AND newer.revision > NEW.expected_revision
    ) THEN
      RAISE EXCEPTION 'A grade amendment must correct the latest published revision';
    END IF;

    -- The denominator is frozen at first publication and an amendment corrects
    -- the mark, never the scale.
    IF NEW.proposed_score > previous_maximum THEN
      RAISE EXCEPTION 'A proposed amendment score is outside the frozen maximum score';
    END IF;
    -- A proposal that changes nothing is not an amendment. Since SRS M07-02
    -- the feedback columns hold per-write AES-GCM envelopes, so equal plain text
    -- no longer means equal bytes here; the service compares the decrypted text
    -- before inserting, and this check still catches a byte-identical copy.
    IF (NEW.attempt_id, NEW.proposed_score, NEW.proposed_feedback_plaintext)
      IS NOT DISTINCT FROM (previous_attempt, previous_score, previous_feedback) THEN
      RAISE EXCEPTION 'A grade amendment must change the published value';
    END IF;

    -- The bound attempt must be a clean, still-present submission of this exact
    -- student. The composite foreign key already pins the identity; this pins the
    -- usability the student's record depends on.
    SELECT file.status INTO attempt_state
      FROM submission_attempt attempt
      JOIN private_file file ON file.id = attempt.private_file_id
      WHERE attempt.id = NEW.attempt_id AND file.deleted_at IS NULL;
    IF attempt_state IS NULL THEN
      RAISE EXCEPTION 'A grade amendment requires a live submission attempt';
    END IF;
    IF attempt_state <> 'CLEAN' THEN
      RAISE EXCEPTION 'A grade amendment requires a clean submission attempt';
    END IF;

    -- A person cannot propose a correction to their own student record.
    IF EXISTS (
      SELECT 1 FROM user_account account
      WHERE account.id = NEW.requested_by AND account.person_id = NEW.person_id
    ) THEN
      RAISE EXCEPTION 'A student cannot request an amendment to their own record';
    END IF;

    RETURN NEW;
  END IF;

  -- Everything except the decision columns is immutable. A changed payload is a
  -- new request and a new approval, never an edit of an approved one.
  IF (to_jsonb(NEW) - ARRAY['status', 'version', 'decided_by', 'decided_at',
        'resulting_revision'])
    IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['status', 'version', 'decided_by', 'decided_at',
        'resulting_revision']) THEN
    RAISE EXCEPTION 'Grade amendment payload is immutable; create a new request';
  END IF;
  IF OLD.status <> 'PENDING' THEN
    RAISE EXCEPTION 'A decided grade amendment is final';
  END IF;
  IF NEW.status = 'PENDING' THEN
    RAISE EXCEPTION 'A grade amendment decision must decide';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'A grade amendment decision advances the version exactly once';
  END IF;
  IF NEW.decided_by IS NULL OR NEW.decided_at IS NULL THEN
    RAISE EXCEPTION 'A grade amendment decision records who decided and when';
  END IF;
  IF clock_timestamp() > OLD.expires_at THEN
    RAISE EXCEPTION 'An expired grade amendment cannot be decided';
  END IF;
  IF NEW.status = 'APPROVED' AND NEW.resulting_revision <> OLD.expected_revision + 1 THEN
    RAISE EXCEPTION 'An approved amendment commits exactly the next revision';
  END IF;

  -- Independence is a property of people, not accounts: an alternate account of
  -- the requester or of the student is refused here, not only in the service.
  IF EXISTS (
    SELECT 1 FROM user_account approver
    JOIN user_account requester ON requester.id = OLD.requested_by
    WHERE approver.id = NEW.decided_by
    AND approver.person_id = requester.person_id
  ) THEN
    RAISE EXCEPTION 'Independent person required for an amendment decision';
  END IF;
  IF EXISTS (
    SELECT 1 FROM user_account approver
    WHERE approver.id = NEW.decided_by
    AND approver.person_id = OLD.person_id
  ) THEN
    RAISE EXCEPTION 'A student cannot decide an amendment to their own record';
  END IF;

  RETURN NEW;
END $$;

-- The publication guard holds feedback in local variables; they must be able
-- to carry an envelope, so they become `text` as well.
CREATE OR REPLACE FUNCTION grade_publication_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  published_at timestamptz;
  current_max integer;
  current_version integer;
  next_revision integer;
  draft_attempt uuid;
  draft_score integer;
  draft_feedback text;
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
  amendment_feedback text;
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
