-- Records which named runtime key sealed a TOTP seed so rotation can be audited
-- without storing or logging any key material.
ALTER TABLE totp_factor ADD COLUMN key_id varchar(64) NOT NULL DEFAULT 'totp-env-v1';

ALTER TABLE totp_factor ALTER COLUMN key_id DROP DEFAULT;

ALTER TABLE totp_factor ADD CONSTRAINT totp_factor_key_id_shape
  CHECK (key_id ~ '^[a-z0-9][a-z0-9._-]{0,63}$');
