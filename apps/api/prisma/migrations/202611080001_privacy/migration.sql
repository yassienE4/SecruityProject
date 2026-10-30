-- Privacy rights requests, explicit retention configuration and bounded
-- retention evidence (#23, B23/B24, P34).
--
-- The two mistakes this migration is shaped to prevent:
--
--   * treating *account closure* as *deletion*. A rights request never deletes a
--     person, an account, a published revision, an amendment or an audit row.
--     `privacy_request.subject_user_id` and `evaluator_profile.user_id` are
--     `ON DELETE RESTRICT`, every history guard refuses `DELETE`, and completing
--     an erasure request is only legal once the account's *access* is actually
--     closed. Retained history stays exactly where it was.
--   * treating *retention* as *continued access*. Closing access is what the
--     approved request and the retention job do; the retained row keeps existing.
--
-- The three approved retention targets are configuration, not literals. Each
-- named period lives in `retention_setting`, a CHECK bounds it at the approved
-- ceiling, and every retention decision reads `retention_clock()` so a boundary
-- is testable rather than "whatever clock_timestamp() said today".

CREATE TABLE retention_setting (
  name varchar(40) PRIMARY KEY
    CHECK (name IN ('access-log', 'audit-event', 'evaluator-profile', 'transient')),
  days integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by uuid REFERENCES user_account(id) ON DELETE RESTRICT,
  -- The approved targets are ceilings, not suggestions: access log 14 days,
  -- audit 90 days, evaluator profile 30 days after the final discussion, and a
  -- short 7-day bound for transient delivery material. A period may be shortened
  -- by an operator but never lengthened by editing a row, so a configuration
  -- change cannot silently outlive the reviewed policy. Extending one
  -- evaluator's profile is a separate, individual `retention_extension`.
  CHECK (
    (name = 'access-log' AND days BETWEEN 1 AND 14)
    OR (name = 'audit-event' AND days BETWEEN 1 AND 90)
    OR (name = 'evaluator-profile' AND days BETWEEN 1 AND 30)
    OR (name = 'transient' AND days BETWEEN 1 AND 7)
  )
);
INSERT INTO retention_setting(name, days) VALUES
  ('access-log', 14), ('audit-event', 90), ('evaluator-profile', 30),
  ('transient', 7);

CREATE FUNCTION retention_setting_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Retention periods are configuration and cannot be deleted';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.name IS DISTINCT FROM OLD.name THEN
    RAISE EXCEPTION 'A retention period name is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER retention_setting_guard BEFORE UPDATE OR DELETE ON retention_setting
  FOR EACH ROW EXECUTE FUNCTION retention_setting_guard();

-- The clock every retention decision reads.
--
-- A sweep must be able to evaluate a boundary deterministically ("an hour before
-- the period lapsed" vs "an hour after") without back-dating rows. The setting is
-- session-local and an operator with database access can move it, which is why
-- every destructive statement is still bounded by its own guard against the same
-- floor: an injected instant moves the decision, it never removes the check.
CREATE FUNCTION retention_clock() RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    NULLIF(current_setting('aegis.retention_now', true), '')::timestamptz,
    clock_timestamp())
$$;

CREATE FUNCTION retention_days(setting_name text) RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE configured integer;
BEGIN
  SELECT days INTO configured FROM retention_setting WHERE name = setting_name;
  -- A missing period is a configuration fault, not "retain for ever" and not
  -- "delete everything": refuse rather than guess.
  IF configured IS NULL THEN
    RAISE EXCEPTION 'Retention period % is not configured', setting_name;
  END IF;
  RETURN configured;
END $$;

-- ---------------------------------------------------------------------------
-- Identity and authority for a rights request.
-- ---------------------------------------------------------------------------

CREATE TABLE privacy_request (
  id uuid PRIMARY KEY,
  -- The subject is the person whose request this is. `RESTRICT` is deliberate: a
  -- rights workflow never becomes a path that deletes the account it is about.
  subject_user_id uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  kind varchar(20) NOT NULL CHECK (kind IN ('ACCESS', 'ERASURE', 'RESTRICTION')),
  -- Exactly the closed sets the assisted-recovery workflow already uses: how the
  -- person was recognised and through which pre-established channel. There is
  -- deliberately no free-text note, no document reference and no case narrative,
  -- so the handler cannot accumulate a second copy of the record.
  verification_method varchar(40) NOT NULL
    CHECK (verification_method IN ('IN_PERSON', 'TELEPHONE_CALLBACK', 'WRITTEN_CHANNEL')),
  channel_reference varchar(40) NOT NULL
    CHECK (channel_reference IN ('UNIVERSITY_EMAIL', 'REGISTRY_TELEPHONE', 'DEPARTMENT_OFFICE', 'IN_PERSON_DESK')),
  recorded_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  status varchar(20) NOT NULL
    CHECK (status IN ('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'COMPLETED', 'EXPIRED')),
  reviewed_by uuid REFERENCES user_account(id) ON DELETE RESTRICT,
  -- The decided outcome: a closed code, never free text, never a narrative about
  -- the person and never a copy of the retained record.
  outcome varchar(40)
    CHECK (outcome IN ('access-disclosed', 'profile-access-closed', 'processing-restricted')),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  completed_at timestamptz,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  -- A bounded handling window. This is a local review bound, not a retention
  -- period: an untouched request lapses rather than sitting open for ever.
  CHECK (expires_at > requested_at AND expires_at <= requested_at + interval '30 days'),
  CHECK (
    (status = 'PENDING_REVIEW' AND reviewed_by IS NULL AND decided_at IS NULL
      AND completed_at IS NULL AND outcome IS NULL AND version = 0)
    OR (status = 'REJECTED' AND reviewed_by IS NOT NULL AND decided_at IS NOT NULL
      AND completed_at IS NULL AND outcome IS NULL AND version = 1)
    OR (status = 'EXPIRED' AND decided_at IS NOT NULL AND completed_at IS NULL
      AND outcome IS NULL AND version >= 1)
    OR (status = 'APPROVED' AND reviewed_by IS NOT NULL AND decided_at IS NOT NULL
      AND completed_at IS NULL AND outcome IS NOT NULL AND version = 1)
    OR (status = 'COMPLETED' AND reviewed_by IS NOT NULL AND decided_at IS NOT NULL
      AND completed_at IS NOT NULL AND outcome IS NOT NULL AND version = 2)
  )
);
CREATE INDEX privacy_request_subject ON privacy_request(subject_user_id, requested_at);
CREATE INDEX privacy_request_queue ON privacy_request(status, requested_at);
-- One live request of a kind per subject, so a duplicate submission cannot be
-- used to double-handle the same person.
CREATE UNIQUE INDEX privacy_request_open ON privacy_request(subject_user_id, kind)
  WHERE status IN ('PENDING_REVIEW', 'APPROVED');

CREATE FUNCTION privacy_request_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE subject_person uuid;
  recorder_person uuid;
  reviewer_person uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Privacy request history cannot be deleted';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING_REVIEW' THEN
      RAISE EXCEPTION 'A privacy request starts pending review';
    END IF;
    SELECT person_id INTO subject_person FROM user_account WHERE id = NEW.subject_user_id;
    SELECT person_id INTO recorder_person FROM user_account WHERE id = NEW.recorded_by;
    IF subject_person IS NULL OR recorder_person IS NULL
      OR subject_person = recorder_person THEN
      RAISE EXCEPTION 'A request is recorded by a different person';
    END IF;
    RETURN NEW;
  END IF;
  -- Identity, the verification evidence and the handling window never change.
  IF (to_jsonb(NEW) - ARRAY['status', 'reviewed_by', 'decided_at', 'completed_at', 'outcome', 'version'])
    IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'reviewed_by', 'decided_at', 'completed_at', 'outcome', 'version']) THEN
    RAISE EXCEPTION 'Privacy request identity is immutable';
  END IF;
  IF OLD.status IN ('COMPLETED', 'REJECTED', 'EXPIRED') THEN
    RAISE EXCEPTION 'Privacy request is already closed';
  END IF;
  IF NEW.status = 'PENDING_REVIEW' THEN
    RAISE EXCEPTION 'A privacy request does not return to review';
  END IF;
  IF NEW.status IN ('APPROVED', 'REJECTED') THEN
    IF NEW.reviewed_by IS NULL THEN RAISE EXCEPTION 'A review decision needs a reviewer'; END IF;
    IF NEW.decided_at IS NULL THEN RAISE EXCEPTION 'A review decision needs a decision time'; END IF;
    IF OLD.expires_at <= retention_clock() THEN
      RAISE EXCEPTION 'Privacy request handling window has expired';
    END IF;
    SELECT person_id INTO subject_person FROM user_account WHERE id = NEW.subject_user_id;
    SELECT person_id INTO recorder_person FROM user_account WHERE id = NEW.recorded_by;
    SELECT person_id INTO reviewer_person FROM user_account WHERE id = NEW.reviewed_by;
    IF reviewer_person IS NULL OR reviewer_person = subject_person THEN
      RAISE EXCEPTION 'The subject cannot review their own request';
    END IF;
    -- A decision that ends access (erasure or restriction) needs a reviewer who is
    -- neither the subject nor the person who recorded it. A disclosure-only access
    -- request destroys nothing, so the recording officer may still decide it.
    IF NEW.kind IN ('ERASURE', 'RESTRICTION') AND reviewer_person = recorder_person THEN
      RAISE EXCEPTION 'Ending access requires a different reviewer';
    END IF;
    IF NEW.status = 'APPROVED' THEN
      IF NEW.outcome IS NULL THEN RAISE EXCEPTION 'An approval needs a recorded outcome'; END IF;
      IF NEW.kind = 'ERASURE' AND NEW.outcome <> 'profile-access-closed' THEN
        RAISE EXCEPTION 'An erasure approval closes profile access and nothing else';
      END IF;
      IF NEW.kind = 'ACCESS' AND NEW.outcome <> 'access-disclosed' THEN
        RAISE EXCEPTION 'An access approval records a disclosure';
      END IF;
      IF NEW.kind = 'RESTRICTION' AND NEW.outcome <> 'processing-restricted' THEN
        RAISE EXCEPTION 'A restriction approval records restricted processing';
      END IF;
    ELSIF NEW.outcome IS NOT NULL THEN
      RAISE EXCEPTION 'A rejection has no outcome to record';
    END IF;
  END IF;
  IF NEW.status = 'COMPLETED' THEN
    IF OLD.status <> 'APPROVED' THEN RAISE EXCEPTION 'Privacy request is not approved'; END IF;
    IF NEW.completed_at IS NULL THEN RAISE EXCEPTION 'A completion needs a completion time'; END IF;
    IF NEW.completed_at > NEW.expires_at THEN
      RAISE EXCEPTION 'Privacy request handling window has expired';
    END IF;
    -- "Closure is not deletion" is a database rule, not only a service intention:
    -- an erasure request can only be completed once the account's access really is
    -- closed. It says nothing about deleting any retained row.
    IF NEW.kind = 'ERASURE' AND NOT EXISTS (
      SELECT 1 FROM user_account account
      WHERE account.id = NEW.subject_user_id AND account.status = 'CLOSED'
        AND account.disabled_at IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'An erasure request completes only when access is closed';
    END IF;
  END IF;
  IF NEW.status = 'EXPIRED' AND OLD.status <> 'EXPIRED'
    AND OLD.expires_at > retention_clock() THEN
    RAISE EXCEPTION 'Only a lapsed request can expire';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER privacy_request_guard BEFORE INSERT OR UPDATE OR DELETE ON privacy_request
  FOR EACH ROW EXECUTE FUNCTION privacy_request_guard();

-- ---------------------------------------------------------------------------
-- Evaluator profile lifecycle: 30 days after the final assessed discussion.
-- ---------------------------------------------------------------------------

CREATE TABLE evaluator_profile (
  user_id uuid PRIMARY KEY REFERENCES user_account(id) ON DELETE RESTRICT,
  -- When the final assessed discussion happened. Nullable until it is known: the
  -- 30-day clock is started by a recorded instant, never by an invented date and
  -- never by "thirty days after sign-up".
  final_discussion_at timestamptz,
  -- Set once, by the retention job, when access to this profile was actually
  -- closed. It is the "this decision was taken" mark: a profile is never closed
  -- twice and the reconciliation row is written once with it.
  removed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  CHECK (removed_at IS NULL OR (final_discussion_at IS NOT NULL AND removed_at >= final_discussion_at))
);
CREATE INDEX evaluator_profile_discussion
  ON evaluator_profile(final_discussion_at) WHERE final_discussion_at IS NOT NULL;
CREATE INDEX evaluator_profile_due
  ON evaluator_profile(final_discussion_at) WHERE removed_at IS NULL AND final_discussion_at IS NOT NULL;

CREATE FUNCTION evaluator_profile_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE creator_person uuid;
  subject_person uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Evaluator profile metadata cannot be deleted';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT person_id INTO creator_person FROM user_account WHERE id = NEW.created_by;
    SELECT person_id INTO subject_person FROM user_account WHERE id = NEW.user_id;
    IF creator_person IS NULL OR subject_person IS NULL OR creator_person = subject_person THEN
      RAISE EXCEPTION 'A profile lifecycle is recorded by a different person';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.user_id, NEW.created_at, NEW.created_by)
    IS DISTINCT FROM (OLD.user_id, OLD.created_at, OLD.created_by) THEN
    RAISE EXCEPTION 'Evaluator profile identity is immutable';
  END IF;
  IF NEW.final_discussion_at IS NOT NULL AND NEW.final_discussion_at > clock_timestamp() THEN
    RAISE EXCEPTION 'A final discussion instant cannot be in the future';
  END IF;
  -- The 30-day clock starts once. Re-dating the discussion would silently restart
  -- the period, which is exactly the "retention is continued access" mistake:
  -- keeping a profile longer needs an explicit, individually bounded
  -- `retention_extension`, not an edited instant.
  IF OLD.final_discussion_at IS NOT NULL
    AND NEW.final_discussion_at IS DISTINCT FROM OLD.final_discussion_at THEN
    RAISE EXCEPTION 'A recorded final discussion instant is immutable';
  END IF;
  IF NEW.removed_at IS NOT NULL AND OLD.removed_at IS NOT NULL
    AND NEW.removed_at IS DISTINCT FROM OLD.removed_at THEN
    RAISE EXCEPTION 'A recorded profile removal is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER evaluator_profile_guard BEFORE INSERT OR UPDATE OR DELETE ON evaluator_profile
  FOR EACH ROW EXECUTE FUNCTION evaluator_profile_guard();

-- An explicit, individual extension. It moves one profile's removal instant and
-- never lengthens the global period, so the sweep's default remains the reviewed
-- 30-day target.
CREATE TABLE retention_extension (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  extended_until timestamptz NOT NULL,
  reason varchar(40) NOT NULL
    CHECK (reason IN ('ASSESSMENT_DISCUSSION', 'APPEAL_WINDOW', 'STUDENT_REQUEST', 'INCIDENT_REVIEW')),
  decided_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (extended_until > created_at),
  -- A single decision reaches at most about nine months; an extension is a
  -- bounded decision, not an indefinite hold.
  CHECK (extended_until <= created_at + interval '275 days')
);
CREATE INDEX retention_extension_user ON retention_extension(user_id, extended_until);

CREATE FUNCTION retention_extension_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE decider_person uuid;
  subject_person uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Retention extension history cannot be deleted';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'A retention extension is immutable; record a new decision';
  END IF;
  SELECT person_id INTO decider_person FROM user_account WHERE id = NEW.decided_by;
  SELECT person_id INTO subject_person FROM user_account WHERE id = NEW.user_id;
  IF decider_person IS NULL OR subject_person IS NULL OR decider_person = subject_person THEN
    RAISE EXCEPTION 'An extension is decided by a different person';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER retention_extension_guard BEFORE INSERT OR UPDATE OR DELETE ON retention_extension
  FOR EACH ROW EXECUTE FUNCTION retention_extension_guard();

-- ---------------------------------------------------------------------------
-- One definition of "close access without deleting anything".
-- ---------------------------------------------------------------------------
--
-- The operator workflow (#10, `account.close`) and the retention job both need
-- exactly this transition: end every route to the account, keep every row that
-- makes a published mark defensible. Writing it once in SQL means the two cannot
-- drift, and the job does not need a broad account-write grant of its own.
--
-- Nothing here deletes a `person`, a `user_account`, a `grade_publication`, a
-- `grade_amendment` or an `audit_event`; the only deletions are the secret
-- material an account needs in order to authenticate.
CREATE FUNCTION retention_close_profile(p_user uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE current_status varchar(20);
BEGIN
  SELECT status INTO current_status FROM user_account WHERE id = p_user FOR UPDATE;
  IF current_status IS NULL THEN RETURN false; END IF;
  -- Idempotent: closing an already closed account is a no-op, so a repeated or
  -- concurrent sweep cannot re-revoke, re-bump or re-audit.
  IF current_status = 'CLOSED' THEN RETURN false; END IF;
  UPDATE user_account SET status = 'CLOSED', disabled_at = clock_timestamp(),
    password_hash = NULL, auth_version = auth_version + 1 WHERE id = p_user;
  UPDATE mfa_challenge SET revoked_at = clock_timestamp()
    WHERE user_id = p_user AND revoked_at IS NULL;
  -- Recovery codes reference the factor row, so they go first.
  DELETE FROM recovery_code WHERE user_id = p_user;
  DELETE FROM totp_factor WHERE user_id = p_user;
  -- Revocation erases the ciphertext and closes the row in one statement: a
  -- delayed job then finds a terminal row and cannot resurrect the link.
  UPDATE notification SET encrypted_secret = NULL, status = 'revoked',
    reason = COALESCE(reason, 'action-revoked'),
    finished_at = COALESCE(finished_at, clock_timestamp())
    WHERE status = 'queued' AND token_id IN
      (SELECT id FROM action_token WHERE user_id = p_user AND consumed_at IS NULL);
  UPDATE action_token SET consumed_at = clock_timestamp()
    WHERE user_id = p_user AND consumed_at IS NULL;
  UPDATE permission_grant SET revoked_at = clock_timestamp()
    WHERE revoked_at IS NULL AND assignment_id IN
      (SELECT id FROM role_assignment WHERE user_id = p_user);
  UPDATE role_assignment SET revoked_at = clock_timestamp()
    WHERE user_id = p_user AND revoked_at IS NULL;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION retention_close_profile(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION retention_close_profile(uuid) TO aegis_api, aegis_worker;

-- ---------------------------------------------------------------------------
-- Reconciliation evidence for later backup/export/restore work.
-- ---------------------------------------------------------------------------
--
-- These rows exist so a restore can answer "which profiles were closed and which
-- technical rows were reclaimed after this backup?" without carrying the personal
-- data itself: an account identifier, a closed code, a count and an instant. No
-- name, address, grade, body or token. The later backup/restore ticket verifies
-- retention on its own copies; this table is the hand-off, not that verification.
CREATE TABLE retention_reconciliation (
  id uuid PRIMARY KEY,
  kind varchar(32) NOT NULL CHECK (kind IN (
    'PROFILE_CLOSED', 'ACCESS_LOG_EXPIRED', 'AUDIT_EXPIRED', 'ACTION_TOKEN_EXPIRED',
    'DELIVERY_SECRET_ERASED', 'PRIVATE_FILE_ERASED', 'RETENTION_SWEEP')),
  source varchar(32) NOT NULL
    CHECK (source IN ('RETENTION_JOB', 'PRIVACY_REQUEST', 'ACCOUNT_LIFECYCLE')),
  subject_user_id uuid REFERENCES user_account(id) ON DELETE RESTRICT,
  period_name varchar(40) REFERENCES retention_setting(name) ON DELETE RESTRICT,
  affected integer NOT NULL DEFAULT 0 CHECK (affected >= 0),
  batch_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  -- A profile record names its subject; a technical batch does not invent one.
  CHECK ((kind = 'PROFILE_CLOSED') = (subject_user_id IS NOT NULL)),
  -- A technical record only exists when it actually reclaimed something.
  CHECK (kind IN ('PROFILE_CLOSED', 'RETENTION_SWEEP') OR affected > 0)
);
CREATE INDEX retention_reconciliation_batch ON retention_reconciliation(batch_id, occurred_at);
CREATE INDEX retention_reconciliation_time ON retention_reconciliation(occurred_at DESC, id DESC);
CREATE INDEX retention_reconciliation_subject ON retention_reconciliation(subject_user_id)
  WHERE subject_user_id IS NOT NULL;

CREATE FUNCTION retention_reconciliation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Reconciliation evidence cannot be deleted';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'Reconciliation evidence is append-only';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER retention_reconciliation_guard
  BEFORE UPDATE OR DELETE ON retention_reconciliation
  FOR EACH ROW EXECUTE FUNCTION retention_reconciliation_guard();

-- ---------------------------------------------------------------------------
-- The local access log.
-- ---------------------------------------------------------------------------
--
-- Deliberately the weakest useful record: which route class was requested, with
-- which method, at which instant. There is no address, no account, no session, no
-- query string, no path parameter and no response body, so the log cannot become
-- a shadow copy of the domain data it is meant to age out. Attribution and
-- outcomes live in `audit_event`, which has its own 90-day period.
CREATE TABLE access_log (
  id uuid PRIMARY KEY,
  method varchar(8) NOT NULL CHECK (method IN ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS')),
  route_class varchar(24) NOT NULL CHECK (route_class IN (
    'auth', 'recovery', 'lifecycle', 'privacy', 'security', 'academic', 'local', 'other')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX access_log_retention ON access_log(created_at);

CREATE FUNCTION access_log_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Refuses only a row that is still *inside* the configured period. A row at
  -- exactly the boundary is lapsed, matching the sweep's `created_at <=` window.
  IF OLD.created_at > retention_clock() - make_interval(days => retention_days('access-log')) THEN
    RAISE EXCEPTION 'Access log rows are retained for the configured period';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER access_log_guard BEFORE DELETE ON access_log
  FOR EACH ROW EXECUTE FUNCTION access_log_guard();

-- Audit rows are retained for the configured period and then reclaimed, so the
-- 90-day target the specification names is enforceable rather than a claim. The
-- guard is the bound: a row younger than the configured period cannot be removed
-- even by the retention identity, and the application role still cannot delete
-- audit history at all — it never receives DELETE.
CREATE FUNCTION audit_event_retention_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.created_at > retention_clock() - make_interval(days => retention_days('audit-event')) THEN
    RAISE EXCEPTION 'Audit rows are retained for the configured period';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER audit_event_retention_guard BEFORE DELETE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION audit_event_retention_guard();

-- An expired action token may only be reclaimed once it has expired past the
-- transient bound and nothing still references it. The database, not the sweep,
-- decides both.
CREATE FUNCTION action_token_retention_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.expires_at > retention_clock() - make_interval(days => retention_days('transient')) THEN
    RAISE EXCEPTION 'An unexpired action token is not reclaimable';
  END IF;
  IF EXISTS (SELECT 1 FROM notification WHERE token_id = OLD.id) THEN
    RAISE EXCEPTION 'A token referenced by a notification is retained';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER action_token_retention_guard BEFORE DELETE ON action_token
  FOR EACH ROW EXECUTE FUNCTION action_token_retention_guard();

GRANT SELECT ON retention_setting TO aegis_api, aegis_worker;
GRANT EXECUTE ON FUNCTION retention_clock(), retention_days(text)
  TO aegis_api, aegis_worker;

GRANT SELECT, INSERT ON privacy_request TO aegis_api;
GRANT UPDATE (status, reviewed_by, decided_at, completed_at, outcome, version)
  ON privacy_request TO aegis_api;

GRANT SELECT, INSERT ON evaluator_profile TO aegis_api;
GRANT UPDATE (final_discussion_at) ON evaluator_profile TO aegis_api;
-- The retention identity marks a removal and nothing else: it cannot move the
-- discussion instant, and it cannot create or delete a profile row.
GRANT SELECT (user_id, final_discussion_at, removed_at) ON evaluator_profile
  TO aegis_worker;
GRANT UPDATE (removed_at) ON evaluator_profile TO aegis_worker;
GRANT SELECT, INSERT ON retention_extension TO aegis_api;
GRANT SELECT (user_id, extended_until) ON retention_extension TO aegis_worker;

GRANT SELECT, INSERT ON retention_reconciliation TO aegis_api, aegis_worker;
-- The operator read is minimised too: a batch's kind, count and instant, never
-- the subject identifier a profile closure carries.
GRANT SELECT (id, kind, source, period_name, affected, batch_id, occurred_at)
  ON retention_reconciliation TO aegis_api;

GRANT SELECT, INSERT ON access_log TO aegis_api;
GRANT SELECT (id, method, route_class, created_at), DELETE ON access_log TO aegis_worker;

-- Retention identity. Each grant is the narrowest shape that lets the sweep do
-- its one job, and every destructive statement is bounded by a guard above.
--
-- `DELETE` alone is not enough: a bounded delete reads the very columns it
-- filters and orders on, so the column `SELECT` is part of the same grant.
GRANT SELECT (id, created_at) ON audit_event TO aegis_worker;
GRANT DELETE ON audit_event TO aegis_worker;
GRANT SELECT (id, purpose, expires_at, consumed_at) ON action_token TO aegis_worker;
GRANT DELETE ON action_token TO aegis_worker;
