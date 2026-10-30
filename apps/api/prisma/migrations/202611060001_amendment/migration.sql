-- Independently approved grade amendments (#20).
--
-- #19 made `grade_publication` append-only, refused every UPDATE/DELETE and
-- refused any revision other than 1. That refusal is the guarantee that a
-- published mark cannot become an ordinary regrade. This slice widens it
-- *deliberately and narrowly*: a later revision is accepted only when it is the
-- exact immutable payload of an amendment that a second, independent person
-- approved, and only when it corrects the revision immediately before it.
--
-- The shape of the guarantee:
--
--   * `grade_amendment` is the immutable proposal: one exact published revision,
--     one exact attempt, score, plain-text feedback and reason, and the revision
--     the requester saw. Nothing in that payload is updatable — a changed payload
--     is a new request, never an edit.
--   * The only mutable columns are the decision columns, and the row guard refuses
--     a decision that is not final, that is taken after expiry, that is not the
--     single-step PENDING -> APPROVED/REJECTED transition, or that is taken by an
--     account belonging to the requester's person or to the student's person.
--     Independence is compared on `person_id`, so a second account of the same
--     person is not independent.
--   * `grade_publication_guard` still refuses UPDATE and DELETE outright and still
--     numbers revisions densely. It now also refuses a later revision that does
--     not cite an approved amendment, whose container differs, whose attempt /
--     score / feedback differ from the approved payload in any byte, or whose
--     maximum score differs from its predecessor's — the frozen denominator is
--     carried forward, never re-opened.
--   * One amendment can produce at most one revision (partial unique index), so a
--     replay of a decision cannot append a second correction.

CREATE TABLE grade_amendment (
  id uuid PRIMARY KEY,
  -- The container this correction belongs to. Composite keys below bind it to the
  -- exact student, assignment and enrollment, so a wrong student or a wrong
  -- assignment cannot be written even by a direct SQL writer.
  grade_id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  enrollment_id uuid NOT NULL,
  person_id uuid NOT NULL,
  offering_id uuid NOT NULL,
  -- The published revision this request corrects, as the requester read it. The
  -- approved result is always exactly `expected_revision + 1`, so an amendment
  -- can never skip a revision or rewrite the one it named.
  expected_revision integer NOT NULL CHECK (expected_revision >= 1),
  -- The exact proposed payload. Not a "current best" selection: the attempt is
  -- named by the requester and is never re-selected, at request time or on
  -- approval.
  attempt_id uuid NOT NULL,
  proposed_score integer NOT NULL CHECK (proposed_score >= 0 AND proposed_score <= 10000),
  proposed_feedback_plaintext varchar(4000) NOT NULL DEFAULT '',
  -- Why the published value was wrong. Required, bounded, plain text.
  reason varchar(1000) NOT NULL CHECK (length(btrim(reason)) BETWEEN 10 AND 1000),
  status varchar(16) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
  requested_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Requests expire. The instant is server-written and immutable; an expired
  -- request cannot be approved.
  expires_at timestamptz NOT NULL,
  decided_by uuid REFERENCES user_account(id) ON DELETE RESTRICT,
  decided_at timestamptz,
  -- The revision number the approval committed, for the one approved request.
  resulting_revision integer,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  CHECK (expires_at > requested_at AND expires_at <= requested_at + interval '7 days'),
  CHECK (
    (status = 'PENDING' AND version = 0 AND decided_by IS NULL
      AND decided_at IS NULL AND resulting_revision IS NULL)
    OR (status = 'REJECTED' AND version = 1 AND decided_by IS NOT NULL
      AND decided_at IS NOT NULL AND resulting_revision IS NULL)
    OR (status = 'APPROVED' AND version = 1 AND decided_by IS NOT NULL
      AND decided_at IS NOT NULL AND resulting_revision = expected_revision + 1)
  ),
  -- The container...
  FOREIGN KEY (grade_id, assignment_id, enrollment_id, person_id)
    REFERENCES grade(id, assignment_id, enrollment_id, person_id) ON DELETE RESTRICT,
  -- ...the exact attempt of the same assignment, enrollment and person (so a
  -- same-offering wrong-student attempt does not resolve), and the offering half
  -- so a row can never pair an assignment with somebody else's delivery.
  FOREIGN KEY (attempt_id, assignment_id, enrollment_id, person_id)
    REFERENCES submission_attempt(id, assignment_id, enrollment_id, person_id) ON DELETE RESTRICT,
  FOREIGN KEY (assignment_id, offering_id)
    REFERENCES assignment(id, offering_id) ON DELETE RESTRICT,
  FOREIGN KEY (enrollment_id, person_id, offering_id)
    REFERENCES enrollment(id, person_id, offering_id) ON DELETE RESTRICT
);
CREATE INDEX grade_amendment_offering ON grade_amendment(offering_id, requested_at DESC);
CREATE INDEX grade_amendment_grade ON grade_amendment(grade_id, expected_revision);
CREATE INDEX grade_amendment_requester ON grade_amendment(requested_by);
-- At most one *pending or approved* request per published revision: a second live
-- request for the same target would be a second competing decision about one
-- mark. Rejected requests stay as history and do not block a new request.
CREATE UNIQUE INDEX grade_amendment_open_target
  ON grade_amendment(grade_id, expected_revision)
  WHERE status <> 'REJECTED';

CREATE FUNCTION grade_amendment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  previous_revision integer;
  previous_attempt uuid;
  previous_score integer;
  previous_feedback varchar(4000);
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
    -- A proposal that changes nothing is not an amendment.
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
CREATE TRIGGER grade_amendment_guard BEFORE INSERT OR UPDATE OR DELETE ON grade_amendment
  FOR EACH ROW EXECUTE FUNCTION grade_amendment_guard();

-- A published revision now remembers the amendment that produced it. Revision 1
-- has no amendment; every later revision is required to name one.
ALTER TABLE grade_publication ADD COLUMN amendment_id uuid
  REFERENCES grade_amendment(id) ON DELETE RESTRICT;
-- One amendment, at most one revision. A replayed decision cannot append a
-- second correction from the same approved payload. A plain UNIQUE is the right
-- shape here: PostgreSQL treats `NULL`s as distinct, so the revisions that are
-- not amendments (revision 1, and any predecessor row) do not collide, while an
-- amendment that already produced a revision cannot produce another.
ALTER TABLE grade_publication
  ADD CONSTRAINT grade_publication_amendment UNIQUE (amendment_id);

-- The publication guard is widened, not weakened: UPDATE/DELETE are still
-- refused outright, revisions are still dense, and revision 1 still has to equal
-- the confirmed draft exactly. A later revision must be the exact approved
-- amendment payload for the revision it follows, and must carry the same frozen
-- denominator forward.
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

-- The runtime role may propose an amendment, record exactly one decision, read
-- the history and append the approved revision. It holds no DELETE and no grant
-- to rewrite a payload or a published value.
GRANT SELECT, INSERT ON grade_amendment TO aegis_api;
GRANT UPDATE (status, version, decided_by, decided_at, resulting_revision)
  ON grade_amendment TO aegis_api;
