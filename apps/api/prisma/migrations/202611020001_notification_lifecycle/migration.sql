-- Unified reliable-notification lifecycle (B17).
--
-- Invitations, recovery links and account security notices previously lived in
-- three tables with three different state machines. This replaces all three
-- with one row per server-created notification and one lifecycle:
--
--   queued -> sent | expired | revoked | failed        (terminal)
--
-- A delivery secret is required only for a token link. When present it is
-- transient AEAD ciphertext: `secret_purpose` is the associated-data purpose,
-- and the column is nullable solely so delivery, expiry or revocation can erase
-- it. A finished row can never regain a secret, cannot change identity, and
-- cannot be resurrected; only terminal rows may be deleted by retention.

CREATE TABLE notification (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  kind varchar(32) NOT NULL
    CHECK (kind IN ('invitation-activation', 'recovery-link', 'recovery-completed',
      'account-suspended', 'account-closed', 'sessions-revoked')),
  -- One notification per action token: a token cannot be mailed twice by
  -- accident, and resend would have to issue a new token.
  token_id uuid UNIQUE REFERENCES action_token(id) ON DELETE RESTRICT,
  secret_purpose varchar(20) CHECK (secret_purpose IN ('invitation', 'recovery')),
  encrypted_secret text,
  status varchar(16) NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'sent', 'expired', 'revoked', 'failed')),
  -- Five attempts is the bound; the fifth failure is terminal, so a dead
  -- destination cannot be retried forever.
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  reason varchar(40)
    CHECK (reason IN ('action-expired', 'action-consumed', 'action-revoked',
      'account-ineligible', 'destination-not-approved', 'secret-invalid',
      'delivery-failed', 'retry-exhausted')),
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  dedupe_key varchar(160) NOT NULL UNIQUE,
  -- A row is open exactly while it is queued, and a terminal row is closed.
  CHECK ((status = 'queued') = (finished_at IS NULL)),
  -- Only the two link kinds carry a token, and only they may carry a secret.
  CHECK ((kind IN ('invitation-activation', 'recovery-link')) = (token_id IS NOT NULL)),
  CHECK ((token_id IS NULL) = (secret_purpose IS NULL)),
  CHECK (encrypted_secret IS NULL OR (status = 'queued' AND token_id IS NOT NULL))
);
-- Delivery and retry sweep: only open rows are ever candidates.
CREATE INDEX notification_queue ON notification(next_attempt_at) WHERE status = 'queued';
-- Bounded retention scan.
CREATE INDEX notification_retention ON notification(finished_at) WHERE status <> 'queued';
-- Operator status read.
CREATE INDEX notification_target ON notification(user_id, created_at DESC, id DESC);

CREATE FUNCTION notification_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Cleanup may only reclaim finished rows; an open row is still owed a
    -- delivery decision.
    IF OLD.status = 'queued' THEN
      RAISE EXCEPTION 'A queued notification cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.encrypted_secret IS NOT NULL
      AND (NEW.token_id IS NULL OR NEW.status <> 'queued') THEN
      RAISE EXCEPTION 'A delivery secret requires a queued token notification';
    END IF;
    RETURN NEW;
  END IF;
  -- Identity, kind, token binding, secret purpose and dedupe key never change.
  IF (to_jsonb(NEW) - ARRAY['status', 'reason', 'finished_at', 'encrypted_secret',
      'attempts', 'next_attempt_at'])
    IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'reason', 'finished_at',
      'encrypted_secret', 'attempts', 'next_attempt_at']) THEN
    RAISE EXCEPTION 'Notification identity is immutable';
  END IF;
  IF OLD.status <> 'queued'
    AND (to_jsonb(NEW) - ARRAY['encrypted_secret'])
      IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['encrypted_secret']) THEN
    RAISE EXCEPTION 'A finished notification is terminal';
  END IF;
  IF OLD.encrypted_secret IS NULL AND NEW.encrypted_secret IS NOT NULL THEN
    RAISE EXCEPTION 'A delivery secret cannot be reintroduced';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'Notification attempts cannot decrease';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER notification_guard BEFORE INSERT OR UPDATE OR DELETE ON notification
  FOR EACH ROW EXECUTE FUNCTION notification_guard();

-- Preserve in-flight local mail from the previous three-table layout. The
-- secret purpose travels with the ciphertext because it is part of the
-- associated data; moving the blob without it would make it undecryptable.
--
-- Two legacy shapes need normalising rather than copying verbatim:
--   * `attempts` was bounded only by `>= 0` (and a LEAST(...,1000000) bump), so
--     a long-failing local row can exceed the new 0..5 bound. Clamping keeps the
--     row deliverable; the retry policy then terminates it on the next attempt.
--   * `outcome` is nullable, but `finished_at` is not. A closed row with a NULL
--     outcome would otherwise map to 'queued' while keeping a non-null
--     `finished_at`, contradicting CHECK ((status = 'queued') = (finished_at IS
--     NULL)). A closed row with no recorded outcome is treated as expired: it is
--     terminal either way, and only an explicit 'delivered' becomes 'sent'.
INSERT INTO notification (id, user_id, kind, token_id, secret_purpose,
  encrypted_secret, status, attempts, next_attempt_at, created_at, finished_at,
  dedupe_key)
SELECT gen_random_uuid(), token.user_id, 'invitation-activation', mail.token_id,
  'invitation', mail.encrypted_token,
  CASE WHEN mail.finished_at IS NULL THEN 'queued'
    WHEN mail.outcome = 'delivered' THEN 'sent'
    ELSE 'expired' END,
  LEAST(mail.attempts, 5)::smallint, mail.next_attempt_at, token.created_at,
  mail.finished_at, 'invitation:' || mail.token_id
FROM invitation_mail mail JOIN action_token token ON token.id = mail.token_id;

INSERT INTO notification (id, user_id, kind, token_id, secret_purpose,
  encrypted_secret, status, attempts, next_attempt_at, created_at, finished_at,
  dedupe_key)
SELECT gen_random_uuid(), token.user_id, 'recovery-link', mail.token_id,
  'recovery', mail.encrypted_token,
  CASE WHEN mail.finished_at IS NULL THEN 'queued'
    WHEN mail.outcome = 'delivered' THEN 'sent'
    WHEN mail.outcome = 'revoked' THEN 'revoked'
    ELSE 'expired' END,
  LEAST(mail.attempts, 5)::smallint, mail.next_attempt_at, token.created_at,
  mail.finished_at, 'recovery:' || mail.token_id
FROM security_mail mail JOIN action_token token ON token.id = mail.token_id;

INSERT INTO notification (id, user_id, kind, status, attempts, next_attempt_at,
  created_at, finished_at, dedupe_key)
SELECT notice.id, notice.user_id, notice.template,
  CASE WHEN notice.delivered_at IS NULL THEN 'queued' ELSE 'sent' END,
  LEAST(notice.attempts, 5)::smallint, notice.next_attempt_at,
  notice.created_at, notice.delivered_at, 'notice:' || notice.id
FROM account_notification notice;

DROP TABLE invitation_mail;
DROP TABLE security_mail;
DROP TABLE account_notification;

-- The API writes the row and its outbox event in the same transaction as the
-- business mutation. It may only finish a row, never create a secret later.
GRANT SELECT, INSERT ON notification TO aegis_api;
GRANT UPDATE (status, reason, finished_at, encrypted_secret) ON notification TO aegis_api;
-- The worker delivers, retries, erases and reclaims finished rows only.
GRANT SELECT ON notification TO aegis_worker;
GRANT UPDATE (status, reason, finished_at, encrypted_secret, attempts,
  next_attempt_at) ON notification TO aegis_worker;
GRANT DELETE ON notification TO aegis_worker;
-- A recovery link is only deliverable while its request is still approved; the
-- worker reads the request identity for the join and that one status column,
-- and nothing else about the request.
GRANT SELECT (id, status) ON recovery_request TO aegis_worker;
