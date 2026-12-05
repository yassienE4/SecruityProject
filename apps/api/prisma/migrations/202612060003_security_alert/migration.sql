-- SRS M10-03: detections raised by the worker's rules over the audit trail.
--
-- One row per (rule, subject, window). The worker raises and refreshes rows; a
-- security officer acknowledges them through the API. Neither can delete one,
-- and an acknowledgement is final. `subject_id` is an account or audit event id,
-- or the nil UUID for a system-wide rule, so the dedupe key is a plain unique
-- constraint.
CREATE TABLE security_alert (
  id uuid PRIMARY KEY,
  rule varchar(60) NOT NULL,
  severity varchar(10) NOT NULL,
  subject_kind varchar(10) NOT NULL,
  subject_id uuid NOT NULL,
  window_start timestamptz NOT NULL,
  event_count integer NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status varchar(15) NOT NULL DEFAULT 'OPEN',
  acknowledged_by uuid REFERENCES user_account(id) ON DELETE RESTRICT,
  acknowledged_at timestamptz,
  forwarded_at timestamptz,
  CONSTRAINT security_alert_dedupe UNIQUE (rule, subject_kind, subject_id, window_start),
  CONSTRAINT security_alert_shape CHECK (
    rule ~ '^[a-z]+(\.[a-z-]+)+$' AND
    severity IN ('info', 'medium', 'high') AND
    subject_kind IN ('system', 'account', 'event') AND
    event_count >= 1 AND
    status IN ('OPEN', 'ACKNOWLEDGED') AND
    (status = 'ACKNOWLEDGED') = (acknowledged_by IS NOT NULL) AND
    (acknowledged_by IS NULL) = (acknowledged_at IS NULL))
);
CREATE INDEX security_alert_open ON security_alert(status, last_seen_at DESC);

CREATE FUNCTION security_alert_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'security alerts are never deleted' USING ERRCODE = '42501';
  END IF;
  IF NEW.id <> OLD.id OR NEW.rule <> OLD.rule OR NEW.severity <> OLD.severity OR
     NEW.subject_kind <> OLD.subject_kind OR NEW.subject_id <> OLD.subject_id OR
     NEW.window_start <> OLD.window_start OR NEW.first_seen_at <> OLD.first_seen_at OR
     NEW.event_count < OLD.event_count OR
     (OLD.status = 'ACKNOWLEDGED' AND (NEW.status <> OLD.status OR
       NEW.acknowledged_by IS DISTINCT FROM OLD.acknowledged_by OR
       NEW.acknowledged_at IS DISTINCT FROM OLD.acknowledged_at)) THEN
    RAISE EXCEPTION 'a security alert only grows, and an acknowledgement is final'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER security_alert_guard BEFORE UPDATE OR DELETE ON security_alert
FOR EACH ROW EXECUTE FUNCTION security_alert_guard();

-- Where the SIEM forwarder has read up to, per stream.
CREATE TABLE siem_forward_state (
  stream varchar(20) PRIMARY KEY,
  cursor_at timestamptz NOT NULL
);

GRANT SELECT, INSERT ON security_alert TO aegis_worker;
GRANT UPDATE (event_count, last_seen_at, forwarded_at) ON security_alert TO aegis_worker;
GRANT SELECT, INSERT, UPDATE ON siem_forward_state TO aegis_worker;
GRANT SELECT ON security_alert TO aegis_api;
GRANT UPDATE (status, acknowledged_by, acknowledged_at) ON security_alert TO aegis_api;
