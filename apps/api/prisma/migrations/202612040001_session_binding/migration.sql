-- SRS M06-05: bind an authenticated session to a coarse client context.
-- Both values are per-user salted SHA-256 digests (see src/device-binding.ts),
-- never a raw address or User-Agent. Sessions authenticated before this
-- migration have NULL digests and are bound on their next request.
ALTER TABLE mfa_challenge ADD COLUMN device_digest text;
ALTER TABLE mfa_challenge ADD COLUMN network_digest text;
-- Set when the network changes under a live session; every protected request is
-- refused until the holder re-proves their second factor through /auth/step-up.
ALTER TABLE mfa_challenge ADD COLUMN step_up_required_at timestamptz;
ALTER TABLE mfa_challenge ADD CONSTRAINT session_binding_digest_shape
CHECK ((device_digest IS NULL OR device_digest ~ '^[0-9a-f]{64}$') AND
       (network_digest IS NULL OR network_digest ~ '^[0-9a-f]{64}$'));
ALTER TABLE mfa_challenge ADD CONSTRAINT session_binding_after_authentication
CHECK ((device_digest IS NULL AND network_digest IS NULL AND step_up_required_at IS NULL)
       OR consumed_at IS NOT NULL);
