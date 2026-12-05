-- SRS M04-02: every issued transcript PDF is signed with Ed25519 and recorded
-- here, so a third party holding only the file can check that the university
-- issued exactly these bytes. The row stores the digest and the signature, never
-- the document or any mark; the digest is the lookup key for verification.
CREATE TABLE transcript_issue (
  id uuid PRIMARY KEY,
  person_id uuid NOT NULL REFERENCES person(id) ON DELETE RESTRICT,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  document_sha256 bytea NOT NULL UNIQUE,
  signing_key_version integer NOT NULL,
  signature bytea NOT NULL,
  result_count integer NOT NULL,
  CONSTRAINT transcript_issue_shape CHECK (
    octet_length(document_sha256) = 32 AND octet_length(signature) = 64 AND
    signing_key_version BETWEEN 1 AND 1000 AND result_count BETWEEN 0 AND 500)
);
CREATE INDEX transcript_issue_person ON transcript_issue(person_id, issued_at);

-- Append-only: an issued signature is evidence and is never edited or removed,
-- whatever the caller's grants.
CREATE FUNCTION transcript_issue_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'transcript_issue is append-only' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER transcript_issue_immutable
BEFORE UPDATE OR DELETE ON transcript_issue
FOR EACH ROW EXECUTE FUNCTION transcript_issue_immutable();

GRANT SELECT, INSERT ON transcript_issue TO aegis_api;
