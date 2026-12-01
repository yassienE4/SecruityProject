import { Pool } from 'pg';
import { databaseTimeouts } from '../src/database-timeouts';
import { loadKeyring } from '../src/keyring';
import { S3ObjectStore } from '../src/s3-object-store';
import {
  AuditExportError,
  auditExportStatus,
  runAuditExport,
  verifyRemoteExport,
} from '../src/audit-export';

/**
 * Operator entry point for the off-host audit export (#28), run in the
 * one-shot `audit-export` container by `aegis audit-export`.
 *
 *   run     seal, upload, read back, confirm, expire; exit 1 on any failure
 *   status  lag and pending batches; exit 1 when lag exceeds the limit
 *   verify  download everything and verify against the local checkpoints
 *
 * Output is one JSON line. It names steps, sequences and counts, never a key,
 * credential, endpoint path or audit row.
 */

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function store() {
  return new S3ObjectStore({
    endpoint: required('AEGIS_AUDIT_EXPORT_ENDPOINT'),
    bucket: required('AEGIS_AUDIT_EXPORT_BUCKET'),
    region: required('AEGIS_AUDIT_EXPORT_REGION'),
    accessKeyId: required('AWS_ACCESS_KEY_ID'),
    secretAccessKey: required('AWS_SECRET_ACCESS_KEY'),
  });
}

async function main(command: string | undefined) {
  const pool = new Pool({
    connectionString: required('WORKER_DATABASE_URL'),
    max: 2,
    ...databaseTimeouts,
  });
  try {
    if (command === 'status') {
      const limit = Number(
        process.env.AEGIS_AUDIT_EXPORT_MAX_LAG_SECONDS ?? 900,
      );
      const status = await auditExportStatus(pool);
      const ok = status.lagSeconds <= limit;
      console.log(
        JSON.stringify({ event: 'audit-export.status', ok, limit, ...status }),
      );
      return ok ? 0 : 1;
    }
    const keyring = loadKeyring(required('AEGIS_KEYRING_FILE'));
    if (command === 'run') {
      const summary = await runAuditExport(pool, store(), keyring);
      console.log(JSON.stringify({ event: 'audit-export.run', ...summary }));
      return 0;
    }
    if (command === 'verify') {
      const result = await verifyRemoteExport(pool, store(), keyring);
      console.log(
        JSON.stringify({
          event: 'audit-export.verify',
          ok: result.ok,
          batches: result.batches,
          rows: result.rows,
          head: result.head?.sequence ?? null,
          findings: result.findings,
        }),
      );
      return result.ok ? 0 : 1;
    }
    console.error('usage: audit-export run|status|verify');
    return 2;
  } finally {
    await pool.end();
  }
}

main(process.argv[2]).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const detail =
      error instanceof AuditExportError
        ? { step: error.step, sequence: error.sequence }
        : error instanceof Error && / is not set$/.test(error.message)
          ? { error: error.message }
          : { error: error instanceof Error ? error.name : 'unknown' };
    console.log(JSON.stringify({ event: 'audit-export.failed', ...detail }));
    process.exitCode = 1;
  },
);
