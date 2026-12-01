import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { readEnvironment } from '../../src/environment';
import { parseKeyring } from '../../src/keyring';
import { sweepRetention } from '../../src/retention';
import {
  AuditExportError,
  auditExportStatus,
  runAuditExport,
  verifyRemoteExport,
} from '../../src/audit-export';
import { startFakeS3, type FakeS3 } from '../helpers/fake-s3';

const day = 86_400_000;
const checkpointMaterial = 'c7'.repeat(32);
const keyring = parseKeyring({
  formatVersion: 1,
  keys: [
    {
      purpose: 'audit-checkpoint',
      version: 1,
      id: 'audit-checkpoint-test-a',
      material: checkpointMaterial,
    },
  ],
});
const noSleep = async () => undefined;

/**
 * Off-host audit export through real PostgreSQL, run as the worker identity the
 * one-shot export container uses, against a local S3-compatible endpoint driven
 * by the real S3 client. Everything here is a fixture: no Backblaze B2 request
 * is made, so this is not evidence of the authorized off-host integration.
 */
describe('off-host audit export through real PostgreSQL', () => {
  let admin: Pool;
  let worker: Pool;
  let s3: FakeS3;

  beforeAll(() => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable database required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    worker = new Pool({ connectionString: environment.WORKER_DATABASE_URL });
  });

  beforeEach(async () => {
    // Each case starts an independent chain against an empty bucket *and* an
    // empty audit table. Without the audit truncation a case inherits rows that
    // earlier suites in the same run committed: batch 1 would then seal them,
    // and a later forged-clock retention sweep in this file would delete rows
    // that the sealed batch still has to regenerate. That produced a
    // `regenerate` failure only in a full-suite run, never for this spec alone.
    // TRUNCATE is the only way to clear them — the retention guard refuses a
    // row DELETE, and no runtime role has DELETE on `audit_event` anyway.
    await admin.query('TRUNCATE audit_export_batch, audit_event');
    s3 = await startFakeS3();
  });

  afterEach(async () => {
    await s3.close();
  });

  afterAll(async () => {
    await admin.query('TRUNCATE audit_export_batch');
    await Promise.all([admin.end(), worker.end()]);
  });

  async function insertAudit(count: number, createdAt?: Date) {
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const id = randomUUID();
      ids.push(id);
      await admin.query(
        `INSERT INTO audit_event(id, action, correlation_id, outcome, created_at)
         VALUES ($1, 'synthetic.export.probe', $2, 'success', COALESCE($3, now()))`,
        [id, randomUUID(), createdAt ?? null],
      );
    }
    return ids;
  }

  /** Every audit row id found in the uploaded batch objects, with repeats. */
  function exportedIds() {
    const ids: string[] = [];
    for (const [key, body] of s3.objects)
      if (key.includes('/batches/'))
        for (const line of body.toString('utf8').split('\n').filter(Boolean))
          ids.push((JSON.parse(line) as { id: string }).id);
    return ids;
  }

  const run = (options: Parameters<typeof runAuditExport>[3] = {}) =>
    runAuditExport(worker, s3.store, keyring, { sleep: noSleep, ...options });

  it('orders the cursor by transaction number, not by its text form', async () => {
    // Transaction IDs of different digit counts: sorted as text, "100" would precede
    // "9", the sealed last row would not be the numerically last one, and the sealed
    // batch could not be regenerated for upload.
    const ids: string[] = [];
    for (const transaction of ['9', '10', '99', '100']) {
      const id = randomUUID();
      ids.push(id);
      await admin.query(
        `INSERT INTO audit_event(id, action, correlation_id, outcome, export_tx)
         VALUES ($1, 'synthetic.export.order', $2, 'success', $3::xid8)`,
        [id, randomUUID(), transaction],
      );
    }
    const summary = await run({ batchSize: 3, maxBatches: 100_000 });
    expect(summary.skipped).toBe(false);
    const exported = exportedIds().filter((id) => ids.includes(id));
    expect(exported).toEqual(ids);
    const verified = await verifyRemoteExport(worker, s3.store, keyring);
    expect(verified.findings).toEqual([]);
  });

  it('exports committed audit rows as a verifiable chain and reports no lag', async () => {
    const ids = await insertAudit(5);
    const summary = await run({ batchSize: 2, maxBatches: 100_000 });
    expect(summary.skipped).toBe(false);
    expect(summary.exported).toBeGreaterThanOrEqual(3);

    const exported = exportedIds();
    for (const id of ids)
      expect(exported.filter((value) => value === id)).toHaveLength(1);
    expect(new Set(exported).size).toBe(exported.length);

    const verified = await verifyRemoteExport(worker, s3.store, keyring);
    expect(verified.findings).toEqual([]);
    expect(verified.ok).toBe(true);

    const status = await auditExportStatus(worker);
    expect(status).toMatchObject({
      pendingBatches: 0,
      unsealedRows: 0,
      lagSeconds: 0,
    });
  });

  it('re-uploads identical bytes after a crash between upload and confirmation', async () => {
    const ids = await insertAudit(3);
    await expect(
      run({
        afterUpload: () => {
          throw new Error('simulated crash');
        },
      }),
    ).rejects.toThrow('simulated crash');
    const uploaded = new Map(s3.objects);
    const pending = await auditExportStatus(worker);
    expect(pending.pendingBatches).toBe(1);
    expect(pending.lagSeconds).toBeGreaterThanOrEqual(0);
    expect(pending.oldestUnexportedAt).not.toBeNull();

    const retried = await run();
    expect(retried).toMatchObject({ sealed: 0, exported: 1 });
    // Same keys, same bytes: the retry did not reseal or rewrite history.
    expect([...s3.objects.keys()].sort()).toEqual([...uploaded.keys()].sort());
    for (const [key, body] of uploaded)
      expect(s3.objects.get(key)).toEqual(body);
    for (const id of ids)
      expect(exportedIds().filter((value) => value === id)).toHaveLength(1);
    expect((await auditExportStatus(worker)).pendingBatches).toBe(0);
    expect((await verifyRemoteExport(worker, s3.store, keyring)).ok).toBe(true);
  });

  it('gives up after bounded attempts, confirms nothing, and recovers later', async () => {
    await insertAudit(1);
    const sleeps: number[] = [];
    s3.failNext(1000, 503);
    const failure = await run({
      attempts: 3,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AuditExportError);
    expect((failure as AuditExportError).step).toBe('upload');
    // The message is safe for an alert body: no key, endpoint or credential.
    expect((failure as Error).message).toBe(
      'Audit export failed at upload for batch 1',
    );
    expect(sleeps).toEqual([1000, 2000]);
    expect(s3.requests.filter((r) => r.method === 'PUT')).toHaveLength(3);
    expect((await auditExportStatus(worker)).pendingBatches).toBe(1);

    s3.failNext(0);
    expect(await run()).toMatchObject({ sealed: 0, exported: 1 });
    expect((await auditExportStatus(worker)).pendingBatches).toBe(0);
  });

  it('refuses to confirm a batch whose read-back differs', async () => {
    await insertAudit(1);
    s3.corruptReads = true;
    await expect(run()).rejects.toMatchObject({ step: 'upload' });
    expect((await auditExportStatus(worker)).pendingBatches).toBe(1);
    s3.corruptReads = false;
    await run();
    expect((await auditExportStatus(worker)).pendingBatches).toBe(0);
  });

  it('exports a row whose transaction commits after later rows were exported', async () => {
    const late = await admin.connect();
    try {
      await late.query('BEGIN');
      const lateId = randomUUID();
      await late.query(
        `INSERT INTO audit_event(id, action, correlation_id, outcome)
         VALUES ($1, 'synthetic.export.late', $2, 'success')`,
        [lateId, randomUUID()],
      );
      // A row committed while the late transaction is still open.
      const [earlyId] = await insertAudit(1);
      await run();
      expect(exportedIds()).not.toContain(lateId);
      expect(
        (await auditExportStatus(worker)).unsealedRows,
      ).toBeGreaterThanOrEqual(1);

      await late.query('COMMIT');
      await run();
      const exported = exportedIds();
      expect(exported.filter((id) => id === lateId)).toHaveLength(1);
      expect(exported.filter((id) => id === earlyId)).toHaveLength(1);
      expect(new Set(exported).size).toBe(exported.length);
      expect(await auditExportStatus(worker)).toMatchObject({
        unsealedRows: 0,
        pendingBatches: 0,
      });
      expect((await verifyRemoteExport(worker, s3.store, keyring)).ok).toBe(
        true,
      );
    } finally {
      await late.query('ROLLBACK').catch(() => undefined);
      late.release();
    }
  });

  it('lets only one of two concurrent runs export', async () => {
    await insertAudit(4);
    const [first, second] = await Promise.all([
      run({ batchSize: 1, maxBatches: 100_000 }),
      run({ batchSize: 1, maxBatches: 100_000 }),
    ]);
    expect([first.skipped, second.skipped].sort()).toEqual([false, true]);
    const exported = exportedIds();
    expect(new Set(exported).size).toBe(exported.length);
    expect((await verifyRemoteExport(worker, s3.store, keyring)).ok).toBe(true);
  });

  it('reports lag for rows not yet exported', async () => {
    await run();
    const at = new Date();
    await insertAudit(1, new Date(at.getTime() - 10 * 60_000));
    const status = await auditExportStatus(worker, at);
    expect(status.unsealedRows).toBe(1);
    expect(status.lagSeconds).toBe(600);
    await run();
    expect((await auditExportStatus(worker, at)).lagSeconds).toBe(0);
  });

  it('expires off-host batches only after the 90-day audit period', async () => {
    await insertAudit(2);
    await run();
    const { rows } = await admin.query<{ last_at: Date }>(
      'SELECT max(last_at) AS last_at FROM audit_export_batch',
    );
    const newest = rows[0]!.last_at.getTime();
    const objectCount = s3.objects.size;

    const justBefore = await run({
      now: () => new Date(newest + 90 * day - 1),
    });
    expect(justBefore.expired).toBe(0);
    expect(s3.objects.size).toBe(objectCount);

    const atBoundary = await run({ now: () => new Date(newest + 90 * day) });
    expect(atBoundary.expired).toBeGreaterThanOrEqual(1);
    expect(s3.objects.size).toBe(0);
    const expired = await admin.query(
      'SELECT 1 FROM audit_export_batch WHERE remote_expired_at IS NULL',
    );
    expect(expired.rowCount).toBe(0);
    // A repeat run has nothing left to expire.
    expect(
      (await run({ now: () => new Date(newest + 90 * day) })).expired,
    ).toBe(0);
  });

  it('detects remote tampering, deletion and rollback against the local copy', async () => {
    await insertAudit(3);
    await run({ batchSize: 1, maxBatches: 100_000 });
    const keys = [...s3.objects.keys()].sort();
    const batches = keys.filter((key) => key.includes('/batches/'));
    expect(batches.length).toBeGreaterThanOrEqual(3);

    const edited = s3.objects.get(batches[1]!)!;
    const tampered = Buffer.from(edited);
    tampered[10]! ^= 0x01;
    s3.objects.set(batches[1]!, tampered);
    let result = await verifyRemoteExport(worker, s3.store, keyring);
    expect(result.findings).toContainEqual({
      sequence: 2,
      problem: 'content-mismatch',
    });
    s3.objects.set(batches[1]!, edited);

    // Remove the newest batch and checkpoint: the remote copy looks
    // self-consistent, but the local checkpoint says it is short.
    const lastBatch = batches.at(-1)!;
    const lastCheckpoint = lastBatch
      .replace('/batches/', '/checkpoints/')
      .replace('.jsonl', '.json');
    s3.objects.delete(lastBatch);
    s3.objects.delete(lastCheckpoint);
    result = await verifyRemoteExport(worker, s3.store, keyring);
    expect(result.findings.map((finding) => finding.problem)).toEqual([
      'missing-tail',
    ]);
  });

  it('detects deletion of the oldest batches before they are due to expire', async () => {
    await insertAudit(3);
    await run({ batchSize: 1, maxBatches: 100_000 });
    const oldest = [...s3.objects.keys()].sort()[0]!;
    expect(oldest).toMatch(/batches\/0000000001\.jsonl$/);
    s3.objects.delete(oldest);
    s3.objects.delete(
      oldest.replace('/batches/', '/checkpoints/').replace('.jsonl', '.json'),
    );
    const result = await verifyRemoteExport(worker, s3.store, keyring);
    expect(result.findings).toEqual([{ sequence: 1, problem: 'missing' }]);
  });

  it('keeps audit rows past their period until they are exported', async () => {
    await insertAudit(1);
    await run();
    const [stale] = await insertAudit(1, new Date(Date.now() - 100 * day));
    const exists = async () =>
      (await admin.query('SELECT 1 FROM audit_event WHERE id = $1', [stale]))
        .rowCount;

    await sweepRetention(worker);
    expect(await exists()).toBe(1);

    await run();
    await sweepRetention(worker);
    expect(await exists()).toBe(0);
  });

  it('skips audit expiry while an export run holds its lock', async () => {
    // Already exported and past its period: only the run's lock keeps it.
    const [stale] = await insertAudit(1, new Date(Date.now() - 100 * day));
    await run({ maxBatches: 100_000 });
    await insertAudit(1);
    const exists = async () =>
      (await admin.query('SELECT 1 FROM audit_event WHERE id = $1', [stale]))
        .rowCount;

    let release!: () => void;
    const paused = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const atUpload = new Promise<void>((resolve) => (reached = resolve));
    const exporting = run({
      afterUpload: async () => {
        reached();
        await paused;
      },
    });
    await atUpload;
    let keptDuringRun: number | null;
    try {
      await sweepRetention(worker);
      keptDuringRun = await exists();
    } finally {
      release();
      await exporting;
    }
    expect(keptDuringRun).toBe(1);

    await sweepRetention(worker);
    expect(await exists()).toBe(0);
  });

  it('refuses to rewrite or delete a sealed checkpoint as the worker', async () => {
    await insertAudit(1);
    await run();
    await expect(
      worker.query(`UPDATE audit_export_batch SET mac = repeat('0', 64)`),
    ).rejects.toThrow(/permission denied/);
    await expect(
      worker.query('DELETE FROM audit_export_batch'),
    ).rejects.toThrow(/permission denied/);
    await expect(
      worker.query(`UPDATE audit_export_batch SET exported_at = now()`),
    ).rejects.toThrow(/set once/);
    await expect(
      admin.query(`UPDATE audit_export_batch SET row_count = row_count + 1`),
    ).rejects.toThrow(/immutable/);
  });

  it('uploads no key material, credential or free text', async () => {
    await insertAudit(2);
    await run();
    const environment = readEnvironment();
    const secrets = [
      checkpointMaterial,
      'synthetic-application-key',
      new URL(environment.WORKER_DATABASE_URL!).password,
      new URL(environment.MIGRATION_DATABASE_URL!).password,
    ].filter((value) => value.length >= 8);
    for (const body of s3.objects.values()) {
      const text = body.toString('utf8');
      for (const secret of secrets) expect(text).not.toContain(secret);
    }
    const batch = [...s3.objects.entries()].find(([key]) =>
      key.includes('/batches/'),
    )![1];
    const fields = Object.keys(
      JSON.parse(batch.toString('utf8').split('\n')[0]!) as object,
    );
    expect(fields).toEqual([
      'id',
      'action',
      'actorId',
      'targetId',
      'correlationId',
      'outcome',
      'createdAt',
    ]);
  });
});
