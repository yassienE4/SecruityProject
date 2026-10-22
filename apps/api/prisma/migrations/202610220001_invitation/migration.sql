CREATE TABLE invitation_operator (
  user_id uuid PRIMARY KEY REFERENCES user_account(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  credential_hash char(64) UNIQUE NOT NULL,
  enabled boolean NOT NULL DEFAULT true
);
CREATE TABLE identity_attempt (
  bucket char(64) PRIMARY KEY,
  attempts integer NOT NULL CHECK (attempts > 0),
  expires_at timestamptz NOT NULL
);
CREATE INDEX identity_attempt_expiry ON identity_attempt(expires_at);
CREATE TABLE invitation_mail (
  token_id uuid PRIMARY KEY REFERENCES action_token(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  encrypted_token text,
  key_version integer NOT NULL DEFAULT 1 CHECK (key_version = 1),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  outcome varchar(20),
  CHECK ((finished_at IS NULL AND encrypted_token IS NOT NULL) OR (finished_at IS NOT NULL AND encrypted_token IS NULL))
);
GRANT SELECT ON invitation_operator TO aegis_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON identity_attempt TO aegis_api;
GRANT INSERT ON invitation_mail TO aegis_api;
GRANT SELECT, UPDATE ON invitation_mail TO aegis_worker;
GRANT SELECT (id, user_id, purpose, expires_at, consumed_at, created_at) ON action_token TO aegis_worker;
GRANT SELECT (id, email_canonical, status, disabled_at) ON user_account TO aegis_worker;
