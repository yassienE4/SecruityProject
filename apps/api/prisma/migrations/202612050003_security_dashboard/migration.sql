-- SRS M10-02: the security dashboard reports when the tamper-evident audit
-- trail was last sealed for off-host export. The API may read that one column
-- and nothing else of the export ledger (no MACs, no checkpoint material).
GRANT SELECT (sealed_at) ON audit_export_batch TO aegis_api;
