-- Read-only scan timings for the #32 uploads, as one JSON array. :run_id is the
-- run label in the uploaded filenames (capacity-<run>-<n>.pdf). The pg-boss job
-- carries queue creation, start and completion; private_file carries receipt
-- and the recorded verdict time.
SELECT coalesce(json_agg(row_to_json(t) ORDER BY t."receivedAt"), '[]'::json)
FROM (
  SELECT f.status, f.byte_size AS "byteSize", f.received_at AS "receivedAt",
         j.created_on AS "jobCreatedAt", j.started_on AS "startedAt",
         j.completed_on AS "completedAt", f.scanned_at AS "scannedAt",
         j.state AS "jobState", f.scan_attempts AS "scanAttempts"
  FROM private_file f
  LEFT JOIN LATERAL (
    SELECT created_on, started_on, completed_on, state FROM pgboss.job
    WHERE name = 'private_file.scan' AND data->>'privateFileId' = f.id::text
    ORDER BY created_on LIMIT 1
  ) j ON true
  WHERE f.original_filename LIKE 'capacity-' || :'run_id' || '-%.pdf'
) t;
