-- Assisted recovery and account lifecycle (B09).
-- Metadata only: no identity documents, no free-text case notes, no token material.

CREATE TABLE recovery_request (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  verification_method varchar(40) NOT NULL
    CHECK (verification_method IN ('IN_PERSON', 'TELEPHONE_CALLBACK', 'WRITTEN_CHANNEL')),
  channel_reference varchar(40) NOT NULL
    CHECK (channel_reference IN ('UNIVERSITY_EMAIL', 'REGISTRY_TELEPHONE', 'DEPARTMENT_OFFICE', 'IN_PERSON_DESK')),
  recorded_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  privileged boolean NOT NULL,
  status varchar(20) NOT NULL
    CHECK (status IN ('HELD', 'PENDING_APPROVAL', 'APPROVED', 'COMPLETED', 'EXPIRED', 'REJECTED')),
  approved_by uuid REFERENCES user_account(id) ON DELETE RESTRICT,
  decided_at timestamptz,
  expires_at timestamptz NOT NULL,
  completed_at timestamptz,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  CHECK (expires_at > requested_at AND expires_at <= requested_at + interval '2 hours'),
  CHECK ((status IN ('HELD', 'PENDING_APPROVAL') AND approved_by IS NULL AND decided_at IS NULL
      AND completed_at IS NULL AND version = 0 AND privileged)
    OR (status = 'REJECTED' AND approved_by IS NOT NULL AND decided_at IS NOT NULL
      AND completed_at IS NULL AND version = 1 AND privileged)
    OR (status = 'EXPIRED' AND decided_at IS NOT NULL AND completed_at IS NULL AND version >= 1)
    OR (status = 'APPROVED' AND decided_at IS NOT NULL AND completed_at IS NULL AND version = 1
      AND (privileged = (approved_by IS NOT NULL)))
    OR (status = 'COMPLETED' AND completed_at IS NOT NULL AND version = 2
      AND ((privileged AND approved_by IS NOT NULL AND decided_at IS NOT NULL)
        OR (NOT privileged AND approved_by IS NULL))))
);
CREATE INDEX recovery_request_target ON recovery_request(user_id, requested_at);
-- One live recovery per account. A HELD request is retained evidence that
-- authority was missing and, per the no-solo-fallback rule, it keeps blocking
-- further attempts until real authority exists.
CREATE UNIQUE INDEX recovery_request_open_target ON recovery_request(user_id)
  WHERE status IN ('HELD', 'PENDING_APPROVAL', 'APPROVED');

CREATE FUNCTION recovery_request_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_person uuid;
  recorder_person uuid;
  approver_person uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Recovery history cannot be deleted'; END IF;
  IF TG_OP = 'INSERT' THEN
    -- Ordinary recovery is released by the recording officer at once, so it is
    -- inserted already approved with no independent approver. Privileged
    -- recovery always starts undecided.
    IF NEW.privileged AND NEW.status NOT IN ('HELD', 'PENDING_APPROVAL') THEN
      RAISE EXCEPTION 'Privileged recovery starts held or pending independent approval';
    END IF;
    IF NOT NEW.privileged AND (NEW.status <> 'APPROVED' OR NEW.approved_by IS NOT NULL) THEN
      RAISE EXCEPTION 'Ordinary recovery is released by the recording officer';
    END IF;
    SELECT person_id INTO target_person FROM user_account WHERE id = NEW.user_id;
    SELECT person_id INTO recorder_person FROM user_account WHERE id = NEW.recorded_by;
    IF target_person IS NULL OR recorder_person IS NULL OR target_person = recorder_person THEN
      RAISE EXCEPTION 'Recording officer must be a different recorded person';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status', 'approved_by', 'decided_at', 'completed_at', 'version'])
    IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'approved_by', 'decided_at', 'completed_at', 'version']) THEN
    RAISE EXCEPTION 'Recovery request identity is immutable';
  END IF;
  IF OLD.status IN ('COMPLETED', 'EXPIRED', 'REJECTED') THEN
    RAISE EXCEPTION 'Recovery request is already closed';
  END IF;
  IF NEW.status IN ('PENDING_APPROVAL', 'HELD') THEN
    RAISE EXCEPTION 'Recovery cannot return to an undecided state';
  END IF;
  -- A hold means no independent authority was available. Missing authority is
  -- never resolved by the same recorded request: the hold cannot be released.
  IF OLD.status = 'HELD' AND NEW.status = 'APPROVED' THEN
    RAISE EXCEPTION 'Held recovery requires a new recorded request and real authority';
  END IF;
  IF NEW.status IN ('APPROVED', 'REJECTED') THEN
    SELECT person_id INTO target_person FROM user_account WHERE id = NEW.user_id;
    SELECT person_id INTO recorder_person FROM user_account WHERE id = NEW.recorded_by;
    IF NEW.privileged THEN
      IF NEW.approved_by IS NULL THEN
        RAISE EXCEPTION 'Independent decision maker is required';
      END IF;
      SELECT person_id INTO approver_person FROM user_account WHERE id = NEW.approved_by;
      IF approver_person IS NULL OR approver_person IN (target_person, recorder_person) THEN
        RAISE EXCEPTION 'Independent person required';
      END IF;
    ELSIF NEW.approved_by IS NOT NULL THEN
      RAISE EXCEPTION 'Ordinary recovery is released by the recording officer';
    END IF;
    IF NEW.decided_at IS NULL THEN RAISE EXCEPTION 'Decision time is required'; END IF;
    IF OLD.expires_at <= clock_timestamp() THEN RAISE EXCEPTION 'Recovery request has expired'; END IF;
  END IF;
  IF NEW.status = 'COMPLETED' THEN
    IF OLD.status <> 'APPROVED' THEN RAISE EXCEPTION 'Recovery is not approved'; END IF;
    IF NEW.completed_at IS NULL THEN RAISE EXCEPTION 'Completion time is required'; END IF;
    IF NEW.completed_at > NEW.expires_at THEN RAISE EXCEPTION 'Recovery request has expired'; END IF;
    -- Completing sets a fresh password but must never by itself restore access:
    -- the account stays in its restricted state until fresh MFA is verified.
    IF NOT EXISTS (SELECT 1 FROM user_account account WHERE account.id = NEW.user_id
      AND account.status = 'RECOVERY_HOLD' AND account.password_hash IS NOT NULL) THEN
      RAISE EXCEPTION 'Completion cannot restore ordinary access';
    END IF;
  END IF;
  IF NEW.status = 'EXPIRED' AND OLD.status <> 'EXPIRED' AND NEW.expires_at > clock_timestamp() THEN
    RAISE EXCEPTION 'Only an expired request can expire';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER recovery_request_guard BEFORE INSERT OR UPDATE OR DELETE ON recovery_request
  FOR EACH ROW EXECUTE FUNCTION recovery_request_guard();

ALTER TABLE action_token ADD COLUMN recovery_request_id uuid REFERENCES recovery_request(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX action_token_recovery_request ON action_token(recovery_request_id)
  WHERE recovery_request_id IS NOT NULL;
CREATE UNIQUE INDEX action_token_open_recovery ON action_token(user_id)
  WHERE purpose = 'ASSISTED_RECOVERY' AND consumed_at IS NULL;
ALTER TABLE action_token ADD CONSTRAINT action_token_recovery_purpose CHECK (
  (recovery_request_id IS NULL AND purpose <> 'ASSISTED_RECOVERY')
  OR (recovery_request_id IS NOT NULL AND purpose = 'ASSISTED_RECOVERY'));

CREATE TABLE security_mail (
  token_id uuid PRIMARY KEY REFERENCES action_token(id) ON DELETE RESTRICT,
  encrypted_token text,
  key_version integer NOT NULL DEFAULT 1 CHECK (key_version > 0),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  outcome varchar(20) CHECK (outcome IN ('delivered', 'expired', 'revoked')),
  -- The transient ciphertext exists only until delivery or expiry; the bearer
  -- token is never retained after it has been handed to the account.
  CHECK ((finished_at IS NULL AND encrypted_token IS NOT NULL)
    OR (finished_at IS NOT NULL AND encrypted_token IS NULL))
);
CREATE INDEX security_mail_queue ON security_mail(next_attempt_at);

CREATE TABLE account_notification (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  template varchar(40) NOT NULL CHECK (template IN ('recovery-completed', 'account-suspended',
    'account-closed', 'sessions-revoked')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX account_notification_queue ON account_notification(next_attempt_at);

GRANT SELECT, INSERT ON recovery_request TO aegis_api;
GRANT UPDATE (status, approved_by, decided_at, completed_at, version) ON recovery_request TO aegis_api;
-- Invitation and recovery mail share one transient envelope table.
GRANT INSERT ON security_mail TO aegis_api;
GRANT SELECT, UPDATE ON security_mail TO aegis_api;
GRANT SELECT, UPDATE ON security_mail TO aegis_worker;
-- The worker must be able to tell a recovery link from an invitation token.
GRANT SELECT (recovery_request_id) ON action_token TO aegis_worker;
-- Revoking factors and recovery codes is a delete of the secret material; the
-- transition itself is retained in audit_event.
GRANT DELETE ON recovery_code, totp_factor TO aegis_api;
GRANT INSERT ON account_notification TO aegis_api;
GRANT SELECT, UPDATE ON account_notification TO aegis_worker;
