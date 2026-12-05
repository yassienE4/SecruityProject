import { PgBoss } from 'pg-boss';
import { Pool, type PoolClient } from 'pg';
import { z } from 'zod';
import { assertStartupStorage, readEnvironment } from './environment';
import { logger } from './logger';
import { databaseTimeouts } from './database-timeouts';
import { privateFilesGuard, privateFilesRoot } from './private-file-store';
import {
  createScanHandler,
  privateFileScanQueue,
  resolveScanner,
} from './private-file-scan';
import {
  createJanitorHandler,
  privateFileJanitorQueue,
} from './private-file-janitor';
import {
  createNotificationHandler,
  createNotificationReconciler,
  notificationQueue,
} from './notification';
import { createRetentionHandler } from './retention';
import { createDetectionHandler } from './anomaly-detection';
import { createForwardHandler, lokiPusher } from './siem-forwarder';

export const queueName = 'foundation.probe';
const payloadSchema = z.object({ personId: z.uuid() }).strict();

/**
 * Outbox topics the actual dispatcher drains. Each one is a server-created,
 * bounded job payload; nothing here accepts scope or authority from a client.
 */
const outboxTopics = [
  'foundation.probe',
  privateFileScanQueue,
  notificationQueue,
] as const;

export async function createQueueWorker() {
  const environment = readEnvironment();
  // The worker writes receipts and outbox state, so it must apply the same
  // fail-closed storage gate as the API rather than starting on a plaintext
  // fallback volume.
  assertStartupStorage(environment);
  const resolver = privateFilesGuard(environment);
  // Resolve the private-file root at startup so a volume that disappears between
  // boots stops the worker instead of failing every scan later. In verify mode
  // this also refuses an absent or unprovisioned LUKS2 subdirectory.
  privateFilesRoot(resolver);
  const pool = new Pool({
    connectionString: environment.WORKER_DATABASE_URL,
    max: 3,
    ...databaseTimeouts,
  });
  pool.on('error', () => logger.error({ event: 'worker.database.failed' }));
  const boss = new PgBoss({
    connectionString: environment.WORKER_DATABASE_URL,
    schema: 'pgboss',
    migrate: false,
    createSchema: false,
    supervise: true,
    superviseIntervalSeconds: 1,
    monitorIntervalSeconds: 1,
    reindex: false,
    ...databaseTimeouts,
    max: 3,
    options: '-c statement_timeout=5000 -c lock_timeout=3000',
    schedule: false,
  });
  boss.on('error', () => logger.error({ event: 'queue.failed' }));
  let janitor: ReturnType<typeof setInterval> | undefined;
  let notificationSweep: ReturnType<typeof setInterval> | undefined;
  let retentionSweep: ReturnType<typeof setInterval> | undefined;
  let detection: ReturnType<typeof setInterval> | undefined;
  let forwarding: ReturnType<typeof setInterval> | undefined;
  try {
    await boss.start();
    await boss.work<{ personId: string }>(
      queueName,
      { pollingIntervalSeconds: 1 },
      async (jobs) => {
        for (const job of jobs) {
          const payload = payloadSchema.parse(job.data);
          await pool.query(
            'INSERT INTO worker_receipt (dedupe_key, person_id) VALUES ($1, $2) ON CONFLICT (dedupe_key) DO NOTHING',
            [`person:${payload.personId}`, payload.personId],
          );
        }
      },
    );
    const scanner = resolveScanner(environment);
    if (!scanner)
      logger.error({ event: 'private_file.scanner.not-configured' });
    await boss.work(
      privateFileScanQueue,
      // A single failed scan stays visible as ERROR and is retried with a
      // bounded backoff; the handler itself never reports a false clean.
      { pollingIntervalSeconds: 1, batchSize: 1 },
      createScanHandler({
        pool,
        resolver,
        scanner,
        queue: privateFileScanQueue,
      }),
    );
    // Deliveries are driven by an outbox job, and a bounded sweep reconciles a
    // job lost between outbox dispatch and completion and reclaims finished
    // rows. Both run on the worker's own timers, not an OS cron entry.
    await boss.work<{ notificationId: string }>(
      notificationQueue,
      { pollingIntervalSeconds: 1, batchSize: 5 },
      createNotificationHandler(pool),
    );
    // The sweep runs on the worker's own bounded timer, not an OS cron entry:
    // this is not a persistent external schedule.
    const fileSweep = createJanitorHandler(pool, resolver);
    janitor = setInterval(() => void fileSweep(), 10 * 60 * 1000);
    janitor.unref?.();
    void fileSweep();
    const noticeSweep = createNotificationReconciler(pool);
    notificationSweep = setInterval(() => void noticeSweep(), 60 * 1000);
    notificationSweep.unref?.();
    void noticeSweep();
    // Retention runs on the worker's own bounded timer, not an OS cron entry, so
    // no persistent external schedule is created. The sweep is idempotent and
    // concurrency-safe: a second run over the same window finds nothing left and
    // reports `noop` rather than double-deleting.
    const retentionSweepHandler = createRetentionHandler(pool);
    retentionSweep = setInterval(
      () => void retentionSweepHandler(),
      60 * 60 * 1000,
    );
    retentionSweep.unref?.();
    void retentionSweepHandler();
    // SRS M10-03: detection rules once a minute, and forwarding to the SIEM
    // every 15 seconds when a Loki endpoint is configured. Both on the
    // worker's own timers, like the sweeps above.
    const detect = createDetectionHandler(pool);
    detection = setInterval(() => void detect(), 60 * 1000);
    detection.unref?.();
    void detect();
    if (environment.AEGIS_LOKI_PUSH_URL) {
      const forward = createForwardHandler(
        pool,
        lokiPusher(environment.AEGIS_LOKI_PUSH_URL),
      );
      forwarding = setInterval(() => void forward(), 15 * 1000);
      forwarding.unref?.();
    }
  } catch (error) {
    if (detection) clearInterval(detection);
    if (forwarding) clearInterval(forwarding);
    if (janitor) clearInterval(janitor);
    if (notificationSweep) clearInterval(notificationSweep);
    if (retentionSweep) clearInterval(retentionSweep);
    try {
      await boss.stop({ graceful: false });
    } finally {
      await pool.end();
    }
    throw error;
  }
  let dispatching = false;
  let stopping = false;
  let activeClient: PoolClient | undefined;
  const dispatch = async () => {
    if (dispatching || stopping) return;
    dispatching = true;
    let client: PoolClient | undefined;
    try {
      client = await pool.connect();
      activeClient = client;
      await client.query('BEGIN');
      const result = await client.query<{
        id: string;
        topic: string;
        payload: unknown;
      }>(
        `SELECT id, topic, payload FROM outbox_event
         WHERE dispatched_at IS NULL AND topic = ANY($1::text[])
         ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 10`,
        [outboxTopics],
      );
      for (const row of result.rows) {
        if (stopping) throw new Error('Worker stopping');
        const transaction = client;
        const send = (topic: string, payload: object | null | undefined) =>
          boss.send(topic, payload, {
            db: {
              executeSql: (text, values) => transaction.query(text, values),
            },
            // Duplicate outbox rows must not create duplicate scan work, and a
            // scan job may not be silently dropped while another is active.
            singletonKey: `${topic}:${JSON.stringify(payload)}`,
            retryLimit: 5,
            retryDelay: 5,
            retryBackoff: true,
            expireInSeconds: 120,
          });
        if (row.topic === queueName) {
          await send(queueName, payloadSchema.parse(row.payload) as object);
        } else if (row.topic === privateFileScanQueue) {
          const payload = z
            .object({ privateFileId: z.uuid() })
            .strict()
            .parse(row.payload);
          await send(privateFileScanQueue, payload);
        } else if (row.topic === notificationQueue) {
          const payload = z
            .object({ notificationId: z.uuid() })
            .strict()
            .parse(row.payload);
          await send(notificationQueue, payload);
        } else {
          continue;
        }
        await client.query(
          'UPDATE outbox_event SET dispatched_at = now() WHERE id = $1',
          [row.id],
        );
      }
      await client.query('COMMIT');
    } catch {
      if (client) await client.query('ROLLBACK').catch(() => undefined);
      logger.error({ event: 'outbox.dispatch.failed' });
    } finally {
      if (client && activeClient === client) {
        activeClient = undefined;
        client.release();
      }
      dispatching = false;
    }
  };
  const interval = setInterval(
    () =>
      void dispatch().catch(() =>
        logger.error({ event: 'outbox.poll.failed' }),
      ),
    1000,
  );
  await dispatch();
  return {
    boss,
    dispatch,
    async close() {
      stopping = true;
      clearInterval(interval);
      if (detection) clearInterval(detection);
      if (forwarding) clearInterval(forwarding);
      if (janitor) clearInterval(janitor);
      if (notificationSweep) clearInterval(notificationSweep);
      if (retentionSweep) clearInterval(retentionSweep);
      const deadline = Date.now() + 6000;
      while (dispatching && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
      if (activeClient) {
        const abandoned = activeClient;
        activeClient = undefined;
        abandoned.release(true);
      }
      try {
        await boss.stop({ graceful: true, timeout: 5000 });
      } finally {
        await pool.end();
      }
    },
  };
}
