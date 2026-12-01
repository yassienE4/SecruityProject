import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Pool } from 'pg';
import { databaseTimeouts } from '../src/database-timeouts';
import { loadKeyring } from '../src/keyring';
import { S3ObjectStore } from '../src/s3-object-store';
import { sweepRetention } from '../src/retention';
import {
  assertConfirmable,
  checkRestoredConsistency,
  confirmRestore,
  heldStateFindings,
  holdRestoredSystem,
  readOffHostEvents,
  reconcileRevocations,
  recordRestore,
  RestoreError,
  sealReport,
} from '../src/restore';
import { verifyBackupSet } from '../src/restore-verify';
import { measureDrill, type DrillTimeline } from '../src/restore-drill';

/**
 * Operator entry point for the clean-host restore (#30), run in the `tools`
 * container by `aegis restore`. Each command prints one JSON line naming steps,
 * counts and digests, never a key, a credential or a personal record.
 *
 *   verify       check an extracted backup set: hashes, completeness, point age
 *   hold         open the restore record, end every restored credential and token
 *   reconcile    verify the off-host audit chain and replay post-backup revocations
 *   confirm      record the independent signed confirmation of the sealed report
 *   check        assert the restored system is held: no restored credential, factor,
 *                session, token or queued secret is usable
 *   consistency  check restored files against the restored receipts
 *   measure      compute RPO and RTO from a drill timeline
 */

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};
const line = (value: object) => console.log(JSON.stringify(value));

const pool = () =>
  new Pool({
    connectionString: required('MIGRATION_DATABASE_URL'),
    max: 2,
    ...databaseTimeouts,
  });

async function main(command: string | undefined) {
  const { values } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: 'string' },
      'files-dir': { type: 'string' },
      operator: { type: 'string' },
      'synthetic-only': { type: 'boolean' },
      'restore-id': { type: 'string' },
      out: { type: 'string' },
      manifest: { type: 'string' },
      signature: { type: 'string' },
      'trusted-public-key': { type: 'string' },
      timeline: { type: 'string' },
      'max-age-hours': { type: 'string' },
    },
  });

  if (command === 'verify') {
    const keyring = process.env.AEGIS_KEYRING_FILE
      ? loadKeyring(process.env.AEGIS_KEYRING_FILE)
      : undefined;
    const result = await verifyBackupSet(
      values.dir ?? required('AEGIS_RESTORE_DIR'),
      {
        maxAgeHours: values['max-age-hours']
          ? Number(values['max-age-hours'])
          : 24,
        availableKeyringIds: keyring?.describe().map((key) => key.id),
      },
    );
    line({
      event: 'restore.verify',
      ok: result.ok,
      consistencyPoint: result.consistencyPoint?.toISOString() ?? null,
      ageHours: result.ageHours,
      withinRpo: result.withinRpo,
      files: result.files,
      bytes: result.bytes,
      findings: result.findings,
    });
    return result.ok ? 0 : 1;
  }

  if (command === 'measure') {
    const timeline = JSON.parse(
      readFileSync(values.timeline ?? '', 'utf8'),
    ) as DrillTimeline;
    const measurement = measureDrill(timeline);
    line({ event: 'restore.measure', ...measurement });
    return measurement.rpoMet && measurement.rtoMet ? 0 : 1;
  }

  const database = pool();
  try {
    if (command === 'hold') {
      const dir = values.dir ?? required('AEGIS_RESTORE_DIR');
      const meta = JSON.parse(readFileSync(`${dir}/meta.json`, 'utf8')) as {
        consistency_point: string;
        revision: string;
      };
      const snapshot = process.env.AEGIS_RESTORE_SNAPSHOT_ID ?? '';
      const restoreId = await recordRestore(database, {
        snapshotId: snapshot,
        consistencyPoint: new Date(meta.consistency_point),
        operatorName: values.operator ?? required('AEGIS_RESTORE_OPERATOR'),
        syntheticOnly: values['synthetic-only'] === true,
      });
      const summary = await holdRestoredSystem(database, restoreId);
      line({ event: 'restore.hold', restoreId, ...summary });
      return 0;
    }

    if (command === 'reconcile') {
      const restoreId = values['restore-id'] ?? required('AEGIS_RESTORE_ID');
      const run = await database.query<{
        snapshot_id: string;
        consistency_point: Date;
      }>(
        'SELECT snapshot_id, consistency_point FROM restore_run WHERE id = $1',
        [restoreId],
      );
      if (!run.rows[0]) throw new RestoreError('not-found');
      const keyring = loadKeyring(required('AEGIS_KEYRING_FILE'));
      const store = new S3ObjectStore({
        endpoint: required('AEGIS_AUDIT_EXPORT_ENDPOINT'),
        bucket: required('AEGIS_AUDIT_EXPORT_BUCKET'),
        region: required('AEGIS_AUDIT_EXPORT_REGION'),
        accessKeyId: required('AWS_ACCESS_KEY_ID'),
        secretAccessKey: required('AWS_SECRET_ACCESS_KEY'),
      });
      const offHost = await readOffHostEvents(
        database,
        store,
        keyring,
        undefined,
        { consistencyPoint: run.rows[0].consistency_point },
      );
      const report = await reconcileRevocations(database, {
        restoreId,
        snapshotId: run.rows[0].snapshot_id,
        consistencyPoint: run.rows[0].consistency_point,
        offHost,
      });
      // Retention obligations apply to the restored copy as much as to the live
      // one: expired audit rows, access logs, tokens and sessions are reclaimed.
      const retention = await sweepRetention(database);
      const digest = await sealReport(database, report);
      if (values.out)
        writeFileSync(values.out, JSON.stringify(report, null, 2) + '\n');
      line({
        event: 'restore.reconcile',
        restoreId,
        reportSha256: digest,
        postBackupEvents: report.postBackupEvents,
        applied: report.applied,
        alreadyApplied: report.alreadyApplied,
        unresolved: report.unresolved,
        unmapped: report.unmapped,
        retentionChanged: !retention.noop,
      });
      assertConfirmable(report);
      return 0;
    }

    if (command === 'confirm') {
      const result = await confirmRestore(database, {
        restoreId: values['restore-id'] ?? required('AEGIS_RESTORE_ID'),
        manifest: readFileSync(values.manifest ?? ''),
        signature: readFileSync(values.signature ?? ''),
        trustedPublicKey: readFileSync(
          values['trusted-public-key'] ?? '',
          'utf8',
        ),
      });
      line({ event: 'restore.confirm', ...result });
      return 0;
    }

    if (command === 'check') {
      const result = await heldStateFindings(database);
      line({ event: 'restore.check', ...result });
      return result.ok ? 0 : 1;
    }

    if (command === 'consistency') {
      const result = await checkRestoredConsistency(
        database,
        values['files-dir'] ?? '/srv/aegis-data/private-files',
      );
      line({ event: 'restore.consistency', ...result });
      return result.ok ? 0 : 1;
    }
  } finally {
    await database.end();
  }
  console.error(
    'usage: restore verify|hold|reconcile|confirm|check|consistency|measure',
  );
  return 2;
}

main(process.argv[2]).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    line({
      event: 'restore.failed',
      error:
        error instanceof RestoreError
          ? { code: error.code, detail: error.detail }
          : error instanceof Error && / is not set$/.test(error.message)
            ? error.message
            : error instanceof Error
              ? error.name
              : 'unknown',
    });
    process.exitCode = 1;
  },
);
