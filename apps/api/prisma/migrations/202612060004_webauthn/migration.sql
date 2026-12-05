-- SRS M01-07: WebAuthn/FIDO2 passkeys and security keys as an alternative
-- second factor after the password. TOTP stays the enrolled baseline factor
-- (recovery codes are tied to it); a passkey is an extra way to prove the
-- second factor at sign-in and at step-up.
--
-- Only the public key is stored. `credential_id` is the authenticator's
-- base64url credential id; `sign_count` detects a cloned authenticator.
CREATE TABLE webauthn_credential (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  credential_id text NOT NULL UNIQUE,
  public_key bytea NOT NULL,
  sign_count bigint NOT NULL DEFAULT 0,
  transports text[] NOT NULL DEFAULT '{}',
  device_type varchar(20) NOT NULL,
  backed_up boolean NOT NULL,
  name varchar(60) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  CONSTRAINT webauthn_credential_shape CHECK (
    credential_id ~ '^[A-Za-z0-9_-]+$' AND char_length(credential_id) BETWEEN 16 AND 1366 AND
    octet_length(public_key) BETWEEN 32 AND 2048 AND
    sign_count >= 0 AND
    device_type IN ('singleDevice', 'multiDevice') AND
    char_length(btrim(name)) BETWEEN 1 AND 60 AND
    cardinality(transports) <= 8)
);
CREATE INDEX webauthn_credential_user ON webauthn_credential(user_id) WHERE revoked_at IS NULL;

-- Revocation is final; the key material, owner and creation instant never
-- change; the counter only moves forward; rows are never deleted.
CREATE FUNCTION webauthn_credential_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'passkeys are revoked, never deleted' USING ERRCODE = '42501';
  END IF;
  IF OLD.revoked_at IS NOT NULL OR NEW.id <> OLD.id OR NEW.user_id <> OLD.user_id OR
     NEW.credential_id <> OLD.credential_id OR NEW.public_key <> OLD.public_key OR
     NEW.created_at <> OLD.created_at OR NEW.name <> OLD.name OR
     NEW.sign_count < OLD.sign_count THEN
    RAISE EXCEPTION 'a passkey can only be used or revoked' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER webauthn_credential_guard BEFORE UPDATE OR DELETE ON webauthn_credential
FOR EACH ROW EXECUTE FUNCTION webauthn_credential_guard();

-- Every path that removes the TOTP factor (closure, recovery, an operator
-- reset) also ends every passkey, so a passkey registered before a recovery
-- can never come back with the next enrollment.
CREATE FUNCTION webauthn_revoke_with_factor() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE webauthn_credential SET revoked_at = clock_timestamp()
  WHERE user_id = OLD.user_id AND revoked_at IS NULL;
  RETURN OLD;
END $$;
CREATE TRIGGER webauthn_revoke_with_factor AFTER DELETE ON totp_factor
FOR EACH ROW EXECUTE FUNCTION webauthn_revoke_with_factor();

GRANT SELECT, INSERT ON webauthn_credential TO aegis_api;
GRANT UPDATE (sign_count, last_used_at, revoked_at) ON webauthn_credential TO aegis_api;
