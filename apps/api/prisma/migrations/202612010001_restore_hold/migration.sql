-- Clean-host restoration and access reconciliation (#30).
--
-- A restored database is a copy of an older state. Everything in it that proves
-- *who may do what* is therefore evidence of the past, not of the present. This
-- migration gives the restore procedure three things the application can rely on:
--
--   1. `restore_run`: one immutable ledger row per restore, recording which
--      backup was restored, the instant it happened and, once, the independent
--      confirmation that current access was reconciled.
--   2. `restore_hold`: one row per restored account. While a hold is unreleased
--      the account can never become ACTIVE, whatever the application code does.
--   3. `restore_hold_system()`: the single SQL transition that ends every
--      restored credential, token, factor, pending approval and queued secret.
--
-- Holding is deliberately a database rule rather than an application convention:
-- a later service bug, a replayed job or a direct statement from a runtime
-- identity must still not be able to reactivate a restored account.

CREATE TABLE restore_run (
  id uuid PRIMARY KEY,
  snapshot_id varchar(64) NOT NULL CHECK (snapshot_id ~ '^[0-9a-f]{8,64}$'),
  consistency_point timestamptz NOT NULL,
  restored_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  operator_name varchar(120) NOT NULL,
  synthetic_only boolean NOT NULL,
  held_accounts integer NOT NULL DEFAULT 0 CHECK (held_accounts >= 0),
  -- Digest of the canonical reconciliation report; set once, before confirmation.
  report_sha256 char(64) CHECK (report_sha256 ~ '^[0-9a-f]{64}$'),
  -- Obligations the report could not resolve (unreplayable revocations, erasure
  -- completions with no findable subject), sealed with the digest. A restore with any
  -- cannot be confirmed: the database refuses, whatever the caller does.
  open_obligations integer CHECK (open_obligations >= 0),
  reconciled_at timestamptz,
  confirmer_name varchar(120),
  confirmation_sha256 char(64) CHECK (confirmation_sha256 ~ '^[0-9a-f]{64}$'),
  CHECK (consistency_point <= restored_at),
  CHECK ((reconciled_at IS NULL) = (confirmer_name IS NULL)),
  CHECK ((reconciled_at IS NULL) = (confirmation_sha256 IS NULL)),
  CHECK ((report_sha256 IS NULL) = (open_obligations IS NULL)),
  CHECK (reconciled_at IS NULL OR (report_sha256 IS NOT NULL AND open_obligations = 0))
);

-- Keyed by restore *and* account: restoring a backup that itself came from an
-- earlier restore carries that restore's hold rows, and a second restore must be
-- able to hold the same accounts again.
CREATE TABLE restore_hold (
  run_id uuid NOT NULL REFERENCES restore_run(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  prior_status varchar(20) NOT NULL,
  held_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  released_at timestamptz,
  PRIMARY KEY (run_id, user_id)
);
CREATE INDEX restore_hold_open ON restore_hold(user_id) WHERE released_at IS NULL;

CREATE FUNCTION restore_run_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A restore record cannot be deleted';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - ARRAY['held_accounts', 'report_sha256', 'open_obligations',
        'reconciled_at', 'confirmer_name', 'confirmation_sha256'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['held_accounts', 'report_sha256', 'open_obligations',
        'reconciled_at', 'confirmer_name', 'confirmation_sha256']) THEN
      RAISE EXCEPTION 'A restore record is immutable';
    END IF;
    IF OLD.report_sha256 IS NOT NULL AND (NEW.report_sha256 IS DISTINCT FROM OLD.report_sha256
        OR NEW.open_obligations IS DISTINCT FROM OLD.open_obligations) THEN
      RAISE EXCEPTION 'The reconciliation report is sealed once';
    END IF;
    IF OLD.reconciled_at IS NOT NULL THEN
      RAISE EXCEPTION 'A confirmed reconciliation is final';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER restore_run_guard BEFORE UPDATE OR DELETE ON restore_run
  FOR EACH ROW EXECUTE FUNCTION restore_run_guard();

CREATE FUNCTION restore_hold_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A restore hold cannot be deleted';
  END IF;
  IF (to_jsonb(NEW) - 'released_at') IS DISTINCT FROM (to_jsonb(OLD) - 'released_at') THEN
    RAISE EXCEPTION 'A restore hold is immutable';
  END IF;
  IF OLD.released_at IS NOT NULL THEN
    RAISE EXCEPTION 'A released hold is final';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER restore_hold_guard BEFORE UPDATE OR DELETE ON restore_hold
  FOR EACH ROW EXECUTE FUNCTION restore_hold_guard();

-- ---------------------------------------------------------------------------
-- An account under an unreleased hold never becomes ACTIVE.
-- ---------------------------------------------------------------------------
CREATE FUNCTION user_account_restore_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.status = 'ACTIVE' AND OLD.status IS DISTINCT FROM 'ACTIVE'
     AND EXISTS (SELECT 1 FROM restore_hold WHERE user_id = NEW.id AND released_at IS NULL) THEN
    RAISE EXCEPTION 'A restored account is held until current access is reconciled';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER user_account_restore_guard BEFORE UPDATE OF status ON user_account
  FOR EACH ROW EXECUTE FUNCTION user_account_restore_guard();

-- ---------------------------------------------------------------------------
-- A request that was pending when the backup was taken cannot be decided.
-- ---------------------------------------------------------------------------
--
-- Pending approvals and recovery requests are immutable except for their own
-- decision, so they cannot be rewritten at restore time. They are instead made
-- inert: any request created before a restore began can no longer be approved or
-- completed. It can still be rejected or expire. New requests, created after the
-- restore, are unaffected.
CREATE FUNCTION restore_stale(p_created timestamptz) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (SELECT 1 FROM restore_run WHERE p_created <= restored_at)
$$;
REVOKE ALL ON FUNCTION restore_stale(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION restore_stale(timestamptz) TO aegis_api, aegis_worker;

CREATE FUNCTION restore_stale_decision_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- One exception, in the safe direction: an erasure already approved before the
  -- backup may still be completed (its own guard requires the account to be closed),
  -- so a deletion obligation is not lost by restoring.
  IF NEW.status IN ('APPROVED', 'COMPLETED') AND OLD.status IS DISTINCT FROM NEW.status
     AND NOT (TG_TABLE_NAME = 'privacy_request' AND NEW.status = 'COMPLETED'
              AND to_jsonb(NEW) ->> 'kind' = 'ERASURE')
     AND restore_stale((to_jsonb(OLD) ->> TG_ARGV[0])::timestamptz) THEN
    RAISE EXCEPTION 'A request recorded before a restore cannot be decided; record it again';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER restore_stale_decision BEFORE UPDATE ON privilege_request
  FOR EACH ROW EXECUTE FUNCTION restore_stale_decision_guard('created_at');
CREATE TRIGGER restore_stale_decision BEFORE UPDATE ON recovery_request
  FOR EACH ROW EXECUTE FUNCTION restore_stale_decision_guard('requested_at');
CREATE TRIGGER restore_stale_decision BEFORE UPDATE ON grade_amendment
  FOR EACH ROW EXECUTE FUNCTION restore_stale_decision_guard('requested_at');
CREATE TRIGGER restore_stale_decision BEFORE UPDATE ON privacy_request
  FOR EACH ROW EXECUTE FUNCTION restore_stale_decision_guard('requested_at');

-- Redefined once, with the single added exception; the trigger is unchanged.
CREATE OR REPLACE FUNCTION recovery_request_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
  -- A restore ends every request recorded before it (#30): it may be marked
  -- expired at once instead of lingering, unusable, behind the one-live-request rule.
  IF NEW.status = 'EXPIRED' AND OLD.status <> 'EXPIRED' AND NEW.expires_at > clock_timestamp()
     AND NOT restore_stale(OLD.requested_at) THEN
    RAISE EXCEPTION 'Only an expired request can expire';
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- The hold: end every restored way back in.
-- ---------------------------------------------------------------------------
--
-- Owner-only (no grant). It deletes only secret material and session rows, ends
-- tokens and queued deliveries, and moves accounts to a restricted state. It
-- deletes no person, account, grade, amendment, enrollment or audit row.
CREATE FUNCTION restore_hold_system(p_run uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  held integer; ended integer; tokens integer; factors integer; codes integer;
  challenges integer; notices integer; secrets integer; outbox integer;
  jobs integer := 0; sessions integer;
  privilege_pending integer; recovery_pending integer;
  amendment_pending integer; privacy_pending integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM restore_run WHERE id = p_run AND reconciled_at IS NULL) THEN
    RAISE EXCEPTION 'No open restore record %', p_run;
  END IF;
  IF EXISTS (SELECT 1 FROM restore_hold WHERE run_id = p_run) THEN
    RAISE EXCEPTION 'Restore % is already held', p_run;
  END IF;

  -- Record the hold first, with the status each account had in the backup.
  INSERT INTO restore_hold(user_id, run_id, prior_status)
    SELECT id, p_run, status::text FROM user_account WHERE status <> 'CLOSED';
  GET DIAGNOSTICS held = ROW_COUNT;

  -- Credentials and the way back in. A restored password hash, factor or code
  -- proves only what was true at the backup.
  UPDATE user_account SET
      status = CASE WHEN status = 'ACTIVE' THEN 'RECOVERY_HOLD'::"AccountStatus" ELSE status END,
      password_hash = NULL, auth_version = auth_version + 1
    WHERE status <> 'CLOSED' OR password_hash IS NOT NULL;
  GET DIAGNOSTICS ended = ROW_COUNT;
  DELETE FROM session; GET DIAGNOSTICS sessions = ROW_COUNT;
  UPDATE mfa_challenge SET revoked_at = clock_timestamp() WHERE revoked_at IS NULL;
  GET DIAGNOSTICS challenges = ROW_COUNT;
  DELETE FROM recovery_code; GET DIAGNOSTICS codes = ROW_COUNT;
  DELETE FROM totp_factor; GET DIAGNOSTICS factors = ROW_COUNT;

  -- Queued deliveries and the tokens they carry. The ciphertext goes first so a
  -- delayed job finds a terminal row with no secret to send.
  UPDATE notification SET encrypted_secret = NULL, status = 'revoked',
      reason = 'action-revoked', finished_at = clock_timestamp()
    WHERE status = 'queued';
  GET DIAGNOSTICS notices = ROW_COUNT;
  UPDATE notification SET encrypted_secret = NULL WHERE encrypted_secret IS NOT NULL;
  GET DIAGNOSTICS secrets = ROW_COUNT;
  UPDATE action_token SET consumed_at = clock_timestamp() WHERE consumed_at IS NULL;
  GET DIAGNOSTICS tokens = ROW_COUNT;

  -- Restored work queues. A delivery job must not run against a restored row,
  -- and an undispatched delivery event must not be dispatched. Scans are
  -- idempotent and safe to replay, so those events stay.
  UPDATE outbox_event SET dispatched_at = clock_timestamp()
    WHERE dispatched_at IS NULL AND topic = 'notification.deliver';
  GET DIAGNOSTICS outbox = ROW_COUNT;
  IF to_regclass('pgboss.job') IS NOT NULL THEN
    EXECUTE $q$DELETE FROM pgboss.job WHERE name = 'notification.deliver'
      AND state::text IN ('created', 'retry', 'active')$q$;
    GET DIAGNOSTICS jobs = ROW_COUNT;
  END IF;

  -- A recovery request open at the backup is ended now: its link and approval were
  -- issued under authority the restore no longer trusts, and the one-live-request
  -- rule would otherwise block the account's new, verified recovery.
  UPDATE recovery_request SET status = 'EXPIRED', decided_at = clock_timestamp(),
      version = GREATEST(version, 1)
    WHERE status IN ('HELD', 'PENDING_APPROVAL', 'APPROVED');
  GET DIAGNOSTICS recovery_pending = ROW_COUNT;

  -- The other pending approvals are made inert by `restore_stale`, not rewritten:
  -- each can still be rejected, which frees its slot; none can be approved.
  SELECT count(*) INTO privilege_pending FROM privilege_request WHERE status = 'PENDING';
  SELECT count(*) INTO amendment_pending FROM grade_amendment WHERE status = 'PENDING';
  SELECT count(*) INTO privacy_pending FROM privacy_request
    WHERE status IN ('PENDING_REVIEW', 'APPROVED');

  UPDATE restore_run SET held_accounts = held WHERE id = p_run;
  INSERT INTO audit_event(id, action, correlation_id, outcome)
    VALUES (gen_random_uuid(), 'restore.held', gen_random_uuid(), 'success');
  RETURN jsonb_build_object(
    'heldAccounts', held, 'accountsEnded', ended, 'sessions', sessions,
    'mfaChallenges', challenges, 'recoveryCodes', codes, 'totpFactors', factors,
    'queuedNotifications', notices, 'deliverySecretsErased', secrets,
    'actionTokens', tokens, 'outboxCancelled', outbox, 'queueJobsRemoved', jobs,
    'pendingPrivilegeRequests', privilege_pending,
    'openRecoveryRequests', recovery_pending,
    'pendingAmendments', amendment_pending, 'openPrivacyRequests', privacy_pending);
END $$;
REVOKE ALL ON FUNCTION restore_hold_system(uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Independent confirmation, and release by the ordinary recovery path.
-- ---------------------------------------------------------------------------
CREATE FUNCTION restore_seal_report(p_run uuid, p_sha256 char(64), p_open integer) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE restore_run SET report_sha256 = p_sha256, open_obligations = p_open
    WHERE id = p_run AND report_sha256 IS NULL AND reconciled_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The reconciliation report is already sealed or the restore is closed';
  END IF;
END $$;
REVOKE ALL ON FUNCTION restore_seal_report(uuid, char, integer) FROM PUBLIC;

CREATE FUNCTION restore_confirm(
  p_run uuid, p_confirmer varchar, p_report_sha256 char(64), p_confirmation_sha256 char(64)
) RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE restore_run SET reconciled_at = clock_timestamp(), confirmer_name = p_confirmer,
      confirmation_sha256 = p_confirmation_sha256
    WHERE id = p_run AND reconciled_at IS NULL AND report_sha256 = p_report_sha256
      AND open_obligations = 0;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Confirmation does not match a sealed reconciliation report with no open obligations';
  END IF;
  INSERT INTO audit_event(id, action, target_id, correlation_id, outcome)
    VALUES (gen_random_uuid(), 'restore.reconciled', p_run, gen_random_uuid(), 'success');
END $$;
REVOKE ALL ON FUNCTION restore_confirm(uuid, varchar, char, char) FROM PUBLIC;

-- True while this account may not leave a hold: a restore it belongs to has not
-- been independently confirmed. Runtime identities see only this answer.
CREATE FUNCTION restore_hold_blocks(p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM restore_hold hold JOIN restore_run run ON run.id = hold.run_id
    WHERE hold.user_id = p_user AND hold.released_at IS NULL AND run.reconciled_at IS NULL)
$$;
REVOKE ALL ON FUNCTION restore_hold_blocks(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION restore_hold_blocks(uuid) TO aegis_api;

-- Called by the recovery path once known-person verification (and, for a
-- privileged account, independent approval) has happened. It refuses until the
-- restore is confirmed, so release can never precede reconciliation.
CREATE FUNCTION restore_release_hold(p_user uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF restore_hold_blocks(p_user) THEN
    RAISE EXCEPTION 'Restore is not reconciled; the account stays held';
  END IF;
  UPDATE restore_hold SET released_at = clock_timestamp()
    WHERE user_id = p_user AND released_at IS NULL;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION restore_release_hold(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION restore_release_hold(uuid) TO aegis_api;
