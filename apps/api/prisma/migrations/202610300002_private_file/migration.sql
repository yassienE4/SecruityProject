CREATE TYPE "PrivateFileStatus" AS ENUM ('PENDING', 'CLEAN', 'REJECTED', 'ERROR');

-- One private PDF receipt. The row is the trusted receipt: it is only created after the complete
-- bounded body has been written, flushed and hashed on the private volume. The storage key is a
-- random opaque handle, never derived from user input, and no route authorizes by storage key alone.
CREATE TABLE private_file (
  id uuid PRIMARY KEY,
  offering_id uuid NOT NULL REFERENCES permission_offering(id) ON DELETE RESTRICT,
  owner_person_id uuid NOT NULL REFERENCES person(id) ON DELETE RESTRICT,
  status "PrivateFileStatus" NOT NULL DEFAULT 'PENDING',
  storage_key varchar(64) NOT NULL,
  original_filename varchar(120) NOT NULL,
  byte_size integer NOT NULL,
  content_sha256 char(64) NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  scanned_at timestamptz,
  scan_signature varchar(160),
  scan_engine varchar(100),
  scan_signature_version varchar(100),
  failure_reason varchar(40),
  scan_attempts integer NOT NULL DEFAULT 0 CHECK (scan_attempts >= 0),
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  deleted_at timestamptz,
  CHECK (byte_size > 0 AND byte_size <= 20971520),
  CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  CHECK (storage_key ~ '^[a-f0-9]{48}$'),
  CHECK (length(btrim(original_filename)) > 0),
  -- The display name is metadata only. A stored receipt never carries a path separator, a leading
  -- dot, a control character or a non-PDF extension.
  CHECK (original_filename !~ '[/\\]'),
  CHECK (original_filename !~ '^\.'),
  CHECK (original_filename !~ '[[:cntrl:]]'),
  CHECK (original_filename ~* '\.pdf$'),
  CHECK (
    failure_reason IS NULL
    OR failure_reason IN (
      'scanner-unavailable', 'stale-signatures', 'hash-mismatch',
      'storage-missing', 'storage-unreadable', 'scan-error', 'scan-timeout'
    )
  ),
  -- A clean receipt is impossible without a completed clean scan.
  CHECK (status <> 'CLEAN' OR (scanned_at IS NOT NULL AND scan_signature = 'OK' AND scan_engine IS NOT NULL)),
  CHECK (status <> 'REJECTED' OR (scanned_at IS NOT NULL AND scan_signature IS NOT NULL AND scan_signature <> 'OK')),
  CHECK (status <> 'ERROR' OR failure_reason IS NOT NULL),
  CHECK (status <> 'PENDING' OR (scanned_at IS NULL AND scan_signature IS NULL AND failure_reason IS NULL))
);
CREATE UNIQUE INDEX private_file_storage_key ON private_file(storage_key);
CREATE INDEX private_file_owner ON private_file(owner_person_id, received_at DESC);
CREATE INDEX private_file_offering ON private_file(offering_id, status);
CREATE INDEX private_file_retention ON private_file(status, received_at);

CREATE FUNCTION private_file_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Private file receipts cannot be deleted';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (
      NEW.id, NEW.offering_id, NEW.owner_person_id, NEW.storage_key,
      NEW.original_filename, NEW.byte_size, NEW.content_sha256, NEW.received_at
    ) IS DISTINCT FROM (
      OLD.id, OLD.offering_id, OLD.owner_person_id, OLD.storage_key,
      OLD.original_filename, OLD.byte_size, OLD.content_sha256, OLD.received_at
    ) THEN
      RAISE EXCEPTION 'Private file receipt identity and stored digest are immutable';
    END IF;
    IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
      RAISE EXCEPTION 'An erased private file cannot be erased again';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      IF OLD.deleted_at IS NOT NULL THEN
        RAISE EXCEPTION 'Erased private files cannot change scan state';
      END IF;
      -- Scanning only ever moves forward. A transient scanner fault lands in ERROR and a later
      -- attempt on the same, re-verified bytes may still reach a verdict; nothing returns to
      -- PENDING after a detection, and CLEAN/REJECTED are terminal against scanner opinions.
      --
      -- The one permitted demotion is CLEAN -> ERROR for a storage-integrity defect: if the
      -- accepted bytes disappear or change, the receipt must stop claiming a downloadable state.
      -- It can never be a scanner opinion, and the bytes are re-hashed before any later verdict,
      -- so this cannot turn unscanned or substituted content into a clean receipt.
      IF NOT (
        (OLD.status = 'PENDING' AND NEW.status IN ('CLEAN', 'REJECTED', 'ERROR'))
        OR (OLD.status = 'ERROR' AND NEW.status IN ('CLEAN', 'REJECTED'))
        OR (
          OLD.status = 'CLEAN'
          AND NEW.status = 'ERROR'
          AND NEW.failure_reason IN ('storage-missing', 'storage-unreadable', 'hash-mismatch')
        )
      ) THEN
        RAISE EXCEPTION 'Invalid private file transition % -> %', OLD.status, NEW.status;
      END IF;
      IF NEW.status = 'CLEAN' AND (
        NEW.scanned_at IS NULL OR NEW.scan_signature IS DISTINCT FROM 'OK'
        OR NEW.scan_engine IS NULL
      ) THEN
        RAISE EXCEPTION 'A clean private file requires a completed clean scan';
      END IF;
      IF NEW.status = 'REJECTED' AND (
        NEW.scanned_at IS NULL OR NEW.scan_signature IS NULL OR NEW.scan_signature = 'OK'
      ) THEN
        RAISE EXCEPTION 'A rejected private file requires a recorded detection';
      END IF;
      IF NEW.status = 'PENDING' AND NEW.scan_attempts < OLD.scan_attempts THEN
        RAISE EXCEPTION 'Scan attempt accounting cannot be rewound';
      END IF;
    ELSIF OLD.status IN ('CLEAN', 'REJECTED') THEN
      IF (NEW.scanned_at, NEW.scan_signature, NEW.scan_engine, NEW.scan_signature_version)
        IS DISTINCT FROM (OLD.scanned_at, OLD.scan_signature, OLD.scan_engine, OLD.scan_signature_version)
      THEN
        RAISE EXCEPTION 'A completed scan verdict is immutable';
      END IF;
    END IF;
    NEW.version := OLD.version + 1;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER private_file_guard BEFORE UPDATE OR DELETE ON private_file
  FOR EACH ROW EXECUTE FUNCTION private_file_guard();

GRANT SELECT, INSERT ON private_file TO aegis_api;
GRANT UPDATE (status, scanned_at, scan_signature, scan_engine, scan_signature_version,
  failure_reason, scan_attempts, version, deleted_at) ON private_file TO aegis_api;
GRANT SELECT ON private_file TO aegis_worker;
GRANT UPDATE (status, scanned_at, scan_signature, scan_engine, scan_signature_version,
  failure_reason, scan_attempts, version, deleted_at) ON private_file TO aegis_worker;
GRANT INSERT ON audit_event TO aegis_worker;
GRANT SELECT, INSERT ON outbox_event TO aegis_worker;
