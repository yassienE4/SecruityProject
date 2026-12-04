-- Expired authentication throttle buckets (#31).
--
-- `identity_attempt` rows are keyed by source, by account and, since AUTH-01, by
-- source and account together. An expired row only resets on its next hit, so a
-- source spraying distinct addresses left rows behind indefinitely. An expired
-- bucket throttles nothing, so it has no retention period of its own; the
-- worker's sweep reclaims it in bounded batches, like an expired session.
CREATE FUNCTION retention_expire_identity_attempts(p_batch integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE removed integer;
BEGIN
  DELETE FROM identity_attempt WHERE bucket IN (
    SELECT bucket FROM identity_attempt WHERE expires_at < clock_timestamp()
    ORDER BY expires_at LIMIT LEAST(GREATEST(p_batch, 0), 10000));
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END $$;

REVOKE ALL ON FUNCTION retention_expire_identity_attempts(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION retention_expire_identity_attempts(integer) TO aegis_api, aegis_worker;
