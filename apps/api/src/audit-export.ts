import type { Pool, PoolClient } from 'pg';
import type { Keyring } from './keyring';
import {
  encodeBatch,
  genesisMac,
  sealCheckpoint,
  serializeCheckpoint,
  sha256,
  verifyExport,
  type AuditExportRow,
  type Checkpoint,
  type ExportedObject,
  type VerifyResult,
} from './audit-export-integrity';
import type { ObjectStore } from './s3-object-store';

/**
 * Off-host audit export (#28).
 *
 * One run, normally every five minutes from the host timer:
 *
 *  1. **Finish what an earlier run sealed.** A sealed but unconfirmed batch (a
 *     crash or an upload failure after sealing) is regenerated from its cursor
 *     range, must hash to the sealed digest, and is uploaded again. Uploads are
 *     idempotent: the same key always receives the same bytes.
 *  2. **Seal new batches.** Rows are selected by `(export_tx, id)` and only from
 *     transactions older than the snapshot's xmin, so a late-committing
 *     transaction is exported later rather than skipped. The checkpoint row is
 *     committed before anything is uploaded.
 *  3. **Upload, read back, confirm.** Batch and checkpoint are put, read back
 *     and compared byte-for-byte before `exported_at` is set. Each step has a
 *     bounded number of attempts.
 *  4. **Retention.** Remote objects whose newest row is past the audit period
 *     are deleted and the local checkpoint records when.
 *
 * A session advisory lock makes a concurrent run a no-op instead of a race.
 * The loss window is everything after the last confirmed batch: up to one
 * interval plus any outage, and it is exposed as lag, not hidden.
 */

export const auditExportPrefix = 'audit/v1/';
/**
 * "AEGS". Held for a whole run; `retention_expire` takes the same key without
 * waiting and skips audit expiry while it is held, so no row can be reclaimed
 * between being sealed and being confirmed off-host.
 */
export const auditExportLockKey = 0x41454753;
const defaultBatchSize = 5000;
const defaultMaxBatches = 20;

export type AuditExportOptions = {
  now?: () => Date;
  batchSize?: number;
  maxBatches?: number;
  /** Attempts per upload step, including the first. */
  attempts?: number;
  sleep?: (ms: number) => Promise<void>;
  prefix?: string;
  /** Test hook: runs after a batch is uploaded and read back, before it is confirmed. */
  afterUpload?: (sequence: number) => void | Promise<void>;
};

export type AuditExportSummary = {
  /** True when another run held the lock; nothing was done. */
  skipped: boolean;
  sealed: number;
  exported: number;
  rows: number;
  expired: number;
};

export type AuditExportStatus = {
  pendingBatches: number;
  unsealedRows: number;
  /** Oldest audit instant not yet confirmed off-host, if any. */
  oldestUnexportedAt: string | null;
  lagSeconds: number;
  lastExportedAt: string | null;
  head: { sequence: number; mac: string } | null;
};

export class AuditExportError extends Error {
  constructor(
    readonly step:
      'regenerate' | 'upload' | 'readback' | 'confirm' | 'retention',
    readonly sequence: number,
  ) {
    super(`Audit export failed at ${step} for batch ${sequence}`);
    this.name = 'AuditExportError';
  }
}

type BatchRow = {
  sequence: number;
  from_tx: string | null;
  from_id: string | null;
  to_tx: string;
  to_id: string;
  row_count: number;
  content_sha256: string;
  mac: string;
  checkpoint: Checkpoint;
};

type AuditRecord = {
  id: string;
  action: string;
  actor_id: string | null;
  target_id: string | null;
  correlation_id: string;
  outcome: string;
  created_at: Date;
  export_tx: string;
};

const pad = (sequence: number) => sequence.toString().padStart(10, '0');
export const batchKey = (prefix: string, sequence: number) =>
  `${prefix}batches/${pad(sequence)}.jsonl`;
export const checkpointKey = (prefix: string, sequence: number) =>
  `${prefix}checkpoints/${pad(sequence)}.json`;

const toExportRow = (record: AuditRecord): AuditExportRow => ({
  id: record.id,
  action: record.action,
  actorId: record.actor_id,
  targetId: record.target_id,
  correlationId: record.correlation_id,
  outcome: record.outcome,
  createdAt: record.created_at,
});

// The selected `export_tx` is text, so an unqualified `ORDER BY export_tx` would bind to
// that output column and sort transaction IDs lexicographically ("10069" before "9932").
// `rowsAfter` therefore orders by the table's own xid8 column.
const auditColumns = `id, action, actor_id, target_id, correlation_id, outcome,
  created_at, export_tx::text AS export_tx`;

/** Rows strictly after `from` (or from the start), ordered by the cursor. */
async function rowsAfter(
  client: Pick<PoolClient, 'query'>,
  from: { tx: string; id: string } | null,
  until:
    | { mode: 'below-xmin'; xmin: string }
    | { mode: 'through'; tx: string; id: string },
  limit: number,
) {
  const parameters: unknown[] = [];
  const conditions: string[] = [];
  if (from) {
    parameters.push(from.tx, from.id);
    conditions.push(`(export_tx, id) > ($1::xid8, $2::uuid)`);
  }
  if (until.mode === 'below-xmin') {
    parameters.push(until.xmin);
    conditions.push(`export_tx < $${parameters.length}::xid8`);
  } else {
    parameters.push(until.tx, until.id);
    conditions.push(
      `(export_tx, id) <= ($${parameters.length - 1}::xid8, $${parameters.length}::uuid)`,
    );
  }
  parameters.push(limit);
  const result = await client.query<AuditRecord>(
    `SELECT ${auditColumns} FROM audit_event
     WHERE ${conditions.join(' AND ')}
     ORDER BY audit_event.export_tx, audit_event.id LIMIT $${parameters.length}`,
    parameters,
  );
  return result.rows;
}

const batchColumns = `sequence, from_tx::text AS from_tx, from_id, to_tx::text AS to_tx,
  to_id, row_count, content_sha256, mac, checkpoint`;

async function headBatch(client: Pick<PoolClient, 'query'>) {
  const result = await client.query<BatchRow>(
    `SELECT ${batchColumns} FROM audit_export_batch ORDER BY sequence DESC LIMIT 1`,
  );
  return result.rows[0] ?? null;
}

/** Seal the next batch in its own transaction; null when nothing is ready. */
async function sealNext(
  client: PoolClient,
  keyring: Keyring,
  now: Date,
  batchSize: number,
): Promise<BatchRow | null> {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    const head = await headBatch(client);
    const snapshot = await client.query<{ xmin: string }>(
      'SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xmin',
    );
    const records = await rowsAfter(
      client,
      head ? { tx: head.to_tx, id: head.to_id } : null,
      { mode: 'below-xmin', xmin: snapshot.rows[0]!.xmin },
      batchSize,
    );
    if (records.length === 0) {
      await client.query('ROLLBACK');
      return null;
    }
    const rows = records.map(toExportRow);
    const batch = encodeBatch(rows);
    const sequence = (head?.sequence ?? 0) + 1;
    const checkpoint = sealCheckpoint(
      {
        sequence,
        rows,
        batch,
        previousMac: head?.mac ?? genesisMac,
        sealedAt: now,
      },
      keyring.active('audit-checkpoint'),
    );
    const last = records.at(-1)!;
    const inserted = await client.query<BatchRow>(
      `INSERT INTO audit_export_batch(sequence, from_tx, from_id, to_tx, to_id,
         row_count, first_at, last_at, content_sha256, previous_mac, mac, key_id,
         key_version, checkpoint, sealed_at)
       VALUES ($1, $2::xid8, $3, $4::xid8, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING ${batchColumns}`,
      [
        sequence,
        head?.to_tx ?? null,
        head?.to_id ?? null,
        last.export_tx,
        last.id,
        checkpoint.rowCount,
        checkpoint.firstAt,
        checkpoint.lastAt,
        checkpoint.contentSha256,
        checkpoint.previousMac,
        checkpoint.mac,
        checkpoint.keyId,
        checkpoint.keyVersion,
        JSON.stringify(checkpoint),
        now,
      ],
    );
    await client.query('COMMIT');
    return inserted.rows[0]!;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/** Rebuild a sealed batch's bytes; they must hash to the sealed digest. */
async function regenerate(client: PoolClient, batch: BatchRow) {
  const records = await rowsAfter(
    client,
    batch.from_tx && batch.from_id
      ? { tx: batch.from_tx, id: batch.from_id }
      : null,
    { mode: 'through', tx: batch.to_tx, id: batch.to_id },
    batch.row_count + 1,
  );
  const bytes = encodeBatch(records.map(toExportRow));
  if (
    records.length !== batch.row_count ||
    sha256(bytes) !== batch.content_sha256
  )
    throw new AuditExportError('regenerate', batch.sequence);
  return bytes;
}

async function withAttempts<T>(
  attempts: number,
  sleep: (ms: number) => Promise<void>,
  step: () => Promise<T>,
  failure: () => AuditExportError,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await step();
    } catch {
      if (attempt >= attempts) throw failure();
      await sleep(Math.min(30_000, 1000 * 2 ** (attempt - 1)));
    }
  }
}

async function upload(
  client: PoolClient,
  store: ObjectStore,
  batch: BatchRow,
  bytes: Buffer,
  options: Required<Pick<AuditExportOptions, 'attempts' | 'sleep' | 'prefix'>> &
    Pick<AuditExportOptions, 'afterUpload'>,
  now: Date,
) {
  const objects: [string, Buffer][] = [
    [batchKey(options.prefix, batch.sequence), bytes],
    [
      checkpointKey(options.prefix, batch.sequence),
      serializeCheckpoint(batch.checkpoint),
    ],
  ];
  for (const [key, body] of objects) {
    await withAttempts(
      options.attempts,
      options.sleep,
      async () => {
        await store.put(key, body);
        const back = await store.get(key);
        if (!back || !back.equals(body)) throw new Error('read-back mismatch');
      },
      () => new AuditExportError('upload', batch.sequence),
    );
  }
  await options.afterUpload?.(batch.sequence);
  try {
    await client.query(
      `UPDATE audit_export_batch SET exported_at = $2
       WHERE sequence = $1 AND exported_at IS NULL`,
      [batch.sequence, now],
    );
  } catch {
    throw new AuditExportError('confirm', batch.sequence);
  }
}

export async function runAuditExport(
  pool: Pool,
  store: ObjectStore,
  keyring: Keyring,
  options: AuditExportOptions = {},
): Promise<AuditExportSummary> {
  const now = options.now ?? (() => new Date());
  const settings = {
    attempts: options.attempts ?? 3,
    sleep:
      options.sleep ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    prefix: options.prefix ?? auditExportPrefix,
    afterUpload: options.afterUpload,
  };
  const batchSize = options.batchSize ?? defaultBatchSize;
  const maxBatches = options.maxBatches ?? defaultMaxBatches;
  // Fail before touching anything when the checkpoint key is absent.
  keyring.active('audit-checkpoint');

  const summary: AuditExportSummary = {
    skipped: false,
    sealed: 0,
    exported: 0,
    rows: 0,
    expired: 0,
  };
  const client = await pool.connect();
  try {
    const locked = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [auditExportLockKey],
    );
    if (!locked.rows[0]?.locked) return { ...summary, skipped: true };
    const exportBatch = async (batch: BatchRow) => {
      const bytes = await regenerate(client, batch);
      await upload(client, store, batch, bytes, settings, now());
      summary.exported += 1;
      summary.rows += batch.row_count;
    };
    try {
      // 1. Batches an earlier run sealed but never confirmed, oldest first.
      const pending = await client.query<BatchRow>(
        `SELECT ${batchColumns} FROM audit_export_batch
         WHERE exported_at IS NULL ORDER BY sequence`,
      );
      for (const batch of pending.rows) await exportBatch(batch);

      // 2 and 3. New batches.
      for (let count = 0; count < maxBatches; count += 1) {
        const batch = await sealNext(client, keyring, now(), batchSize);
        if (!batch) break;
        summary.sealed += 1;
        await exportBatch(batch);
      }

      // 4. Off-host retention, by each batch's newest audit instant, against
      // the same configured period the local audit guard reads.
      const expired = await client.query<{ sequence: number }>(
        `SELECT sequence FROM audit_export_batch
         WHERE exported_at IS NOT NULL AND remote_expired_at IS NULL
           AND last_at <= $1::timestamptz
             - make_interval(days => retention_days('audit-event'))
         ORDER BY sequence`,
        [now()],
      );
      for (const { sequence } of expired.rows) {
        await withAttempts(
          settings.attempts,
          settings.sleep,
          async () => {
            await store.delete(batchKey(settings.prefix, sequence));
            await store.delete(checkpointKey(settings.prefix, sequence));
          },
          () => new AuditExportError('retention', sequence),
        );
        await client.query(
          `UPDATE audit_export_batch SET remote_expired_at = $2
           WHERE sequence = $1 AND remote_expired_at IS NULL`,
          [sequence, now()],
        );
        summary.expired += 1;
      }
      return summary;
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [auditExportLockKey]);
    }
  } finally {
    client.release();
  }
}

export async function auditExportStatus(
  pool: Pool,
  now: Date = new Date(),
): Promise<AuditExportStatus> {
  const head = await headBatch(pool);
  const pending = await pool.query<{
    count: number;
    first_at: Date | null;
  }>(
    `SELECT count(*)::int AS count, min(first_at) AS first_at
     FROM audit_export_batch WHERE exported_at IS NULL`,
  );
  const unsealed = await pool.query<{ count: number; first_at: Date | null }>(
    head
      ? `SELECT count(*)::int AS count, min(created_at) AS first_at FROM audit_event
         WHERE (export_tx, id) > ($1::xid8, $2::uuid)`
      : `SELECT count(*)::int AS count, min(created_at) AS first_at FROM audit_event`,
    head ? [head.to_tx, head.to_id] : [],
  );
  const last = await pool.query<{ at: Date | null }>(
    'SELECT max(exported_at) AS at FROM audit_export_batch',
  );
  const candidates = [pending.rows[0]!.first_at, unsealed.rows[0]!.first_at]
    .filter((value): value is Date => value !== null)
    .map((value) => value.getTime());
  const oldest = candidates.length > 0 ? Math.min(...candidates) : null;
  return {
    pendingBatches: pending.rows[0]!.count,
    unsealedRows: unsealed.rows[0]!.count,
    oldestUnexportedAt: oldest === null ? null : new Date(oldest).toISOString(),
    lagSeconds:
      oldest === null
        ? 0
        : Math.max(0, Math.round((now.getTime() - oldest) / 1000)),
    lastExportedAt: last.rows[0]!.at?.toISOString() ?? null,
    head: head ? { sequence: head.sequence, mac: head.mac } : null,
  };
}

/**
 * Download every remote batch and checkpoint and verify the chain against the
 * local checkpoint copy: every confirmed, unexpired local checkpoint must be
 * present off-host with the same MAC, and nothing unknown locally may be there.
 */
export async function verifyRemoteExport(
  pool: Pool,
  store: ObjectStore,
  keyring: Keyring,
  prefix = auditExportPrefix,
): Promise<VerifyResult> {
  const keys = await store.list(prefix);
  const bySequence = new Map<number, ExportedObject>();
  for (const key of keys) {
    const match = /\/(batches|checkpoints)\/(\d{10})\.(jsonl|json)$/.exec(key);
    if (!match) continue;
    const sequence = Number(match[2]);
    const entry = bySequence.get(sequence) ?? { sequence };
    const body = await store.get(key);
    if (body) {
      if (match[1] === 'batches') entry.batch = body;
      else entry.checkpoint = body;
    }
    bySequence.set(sequence, entry);
  }
  const local = await pool.query<{
    sequence: number;
    mac: string;
    confirmed: boolean;
  }>(
    `SELECT sequence, mac, exported_at IS NOT NULL AS confirmed
     FROM audit_export_batch WHERE remote_expired_at IS NULL ORDER BY sequence`,
  );
  return verifyExport([...bySequence.values()], keyring, { local: local.rows });
}
