ALTER TABLE mfa_challenge ADD COLUMN last_activity_at timestamptz;
UPDATE mfa_challenge SET last_activity_at = consumed_at, revoked_at = COALESCE(revoked_at, clock_timestamp())
WHERE consumed_at IS NOT NULL;
ALTER TABLE mfa_challenge ADD CONSTRAINT authenticated_activity_required
CHECK ((consumed_at IS NULL AND last_activity_at IS NULL) OR
       (consumed_at IS NOT NULL AND last_activity_at IS NOT NULL));
