CREATE TABLE mfa_challenge (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  auth_version integer NOT NULL CHECK (auth_version >= 0),
  purpose varchar(20) NOT NULL CHECK (purpose IN ('MFA_ENROLLMENT', 'MFA_CHALLENGE')),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  authenticated_until timestamptz,
  revoked_at timestamptz,
  CHECK ((consumed_at IS NULL AND authenticated_until IS NULL) OR
         (consumed_at IS NOT NULL AND authenticated_until > consumed_at))
);
CREATE INDEX mfa_challenge_user ON mfa_challenge(user_id);
CREATE TABLE totp_factor (
  user_id uuid PRIMARY KEY REFERENCES user_account(id) ON DELETE RESTRICT,
  encrypted_seed text NOT NULL,
  key_version integer NOT NULL CHECK (key_version > 0),
  enrollment_challenge_id uuid NOT NULL REFERENCES mfa_challenge(id) ON DELETE RESTRICT,
  verified_at timestamptz,
  last_step bigint NOT NULL DEFAULT -1 CHECK (last_step >= -1)
);
CREATE TABLE recovery_code (
  user_id uuid NOT NULL REFERENCES totp_factor(user_id) ON DELETE RESTRICT,
  code_hash char(64) NOT NULL,
  consumed_at timestamptz,
  PRIMARY KEY (user_id, code_hash)
);
GRANT SELECT, INSERT, UPDATE ON mfa_challenge, totp_factor, recovery_code TO aegis_api;
