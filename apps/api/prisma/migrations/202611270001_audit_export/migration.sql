-- Off-host audit export (#28).
--
-- `export_tx` is the inserting transaction's ID. The exporter only takes rows
-- whose transaction is older than its own snapshot's xmin, i.e. transactions
-- that have definitely finished. A long transaction that commits late is
-- therefore exported by a later batch instead of being skipped, which a
-- `created_at` watermark cannot promise. Existing rows all receive this
-- migration's ID, which every future snapshot's xmin exceeds.
ALTER TABLE audit_event
  ADD COLUMN export_tx xid8 NOT NULL DEFAULT pg_current_xact_id();
CREATE INDEX audit_event_export_cursor ON audit_event (export_tx, id);

-- The separately kept local copy of each checkpoint. It holds counts, instants
-- and digests, never an audit row, an identifier from one or key material.
CREATE TABLE audit_export_batch (
  sequence integer PRIMARY KEY CHECK (sequence > 0),
  from_tx xid8,
  from_id uuid,
  to_tx xid8 NOT NULL,
  to_id uuid NOT NULL,
  row_count integer NOT NULL CHECK (row_count > 0),
  first_at timestamptz NOT NULL,
  last_at timestamptz NOT NULL,
  content_sha256 char(64) NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  previous_mac char(64) NOT NULL CHECK (previous_mac ~ '^[0-9a-f]{64}$'),
  mac char(64) NOT NULL CHECK (mac ~ '^[0-9a-f]{64}$'),
  key_id varchar(64) NOT NULL,
  key_version integer NOT NULL,
  checkpoint jsonb NOT NULL,
  sealed_at timestamptz NOT NULL,
  exported_at timestamptz,
  remote_expired_at timestamptz,
  CHECK ((from_tx IS NULL) = (from_id IS NULL)),
  CHECK (first_at <= last_at),
  CHECK (remote_expired_at IS NULL OR exported_at IS NOT NULL)
);
CREATE UNIQUE INDEX audit_export_batch_mac ON audit_export_batch (mac);

-- A sealed checkpoint is never rewritten, and the two lifecycle instants are
-- each set once. Deletion is not granted to anyone at runtime.
CREATE FUNCTION audit_export_batch_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.sequence, NEW.from_tx, NEW.from_id, NEW.to_tx, NEW.to_id, NEW.row_count,
      NEW.first_at, NEW.last_at, NEW.content_sha256, NEW.previous_mac, NEW.mac,
      NEW.key_id, NEW.key_version, NEW.checkpoint, NEW.sealed_at)
     IS DISTINCT FROM
     (OLD.sequence, OLD.from_tx, OLD.from_id, OLD.to_tx, OLD.to_id, OLD.row_count,
      OLD.first_at, OLD.last_at, OLD.content_sha256, OLD.previous_mac, OLD.mac,
      OLD.key_id, OLD.key_version, OLD.checkpoint, OLD.sealed_at) THEN
    RAISE EXCEPTION 'A sealed audit checkpoint is immutable';
  END IF;
  IF OLD.exported_at IS NOT NULL AND NEW.exported_at IS DISTINCT FROM OLD.exported_at THEN
    RAISE EXCEPTION 'exported_at is set once';
  END IF;
  IF OLD.remote_expired_at IS NOT NULL
     AND NEW.remote_expired_at IS DISTINCT FROM OLD.remote_expired_at THEN
    RAISE EXCEPTION 'remote_expired_at is set once';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER audit_export_batch_guard BEFORE UPDATE ON audit_export_batch
  FOR EACH ROW EXECUTE FUNCTION audit_export_batch_guard();

-- The exporter runs as the worker identity in a separate one-shot container
-- that, unlike the worker, has outbound network access. It reads the minimized
-- audit columns and maintains the checkpoint table; nothing else changes.
GRANT SELECT (action, actor_id, target_id, correlation_id, outcome, export_tx)
  ON audit_event TO aegis_worker;
GRANT SELECT, INSERT ON audit_export_batch TO aegis_worker;
GRANT UPDATE (exported_at, remote_expired_at) ON audit_export_batch TO aegis_worker;

-- Once the export is in use, local audit retention never removes a row that
-- has not been confirmed off-host: an export outage longer than the audit
-- period retains evidence (and keeps raising the lag alert) instead of
-- silently losing it, and a sealed batch can always be regenerated. Before the
-- first batch exists the original behaviour is unchanged. While an export run
-- holds its advisory lock (1095059283 = 0x41454753, `auditExportLockKey`),
-- audit expiry is skipped for this sweep rather than racing the sealing
-- snapshot; the next sweep catches up.
CREATE OR REPLACE FUNCTION retention_expire(p_kind text, p_days integer, p_batch integer)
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
    IF NOT pg_try_advisory_xact_lock(1095059283) THEN
      RETURN 0;
    END IF;
    DELETE FROM audit_event WHERE id IN (
      SELECT id FROM audit_event WHERE created_at <= cutoff
        AND (NOT EXISTS (SELECT 1 FROM audit_export_batch)
          OR (export_tx, id) <= (
            SELECT to_tx, to_id FROM audit_export_batch
            WHERE exported_at IS NOT NULL ORDER BY sequence DESC LIMIT 1))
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
