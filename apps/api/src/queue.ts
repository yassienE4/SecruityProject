import { PgBoss } from 'pg-boss';
import { Pool, type PoolClient } from 'pg';
import { z } from 'zod';
import { assertStartupStorage, readEnvironment } from './environment';
import { logger } from './logger';
import { databaseTimeouts } from './database-timeouts';

export const queueName = 'foundation.probe';
const payloadSchema = z.object({ personId: z.uuid() }).strict();

export async function createQueueWorker() {
  const environment = readEnvironment();
  // The worker writes receipts and outbox state, so it must apply the same
  // fail-closed storage gate as the API rather than starting on a plaintext
  // fallback volume.
  assertStartupStorage(environment);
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
  } catch (error) {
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
      const result = await client.query<{ id: string; payload: unknown }>(
        "SELECT id, payload FROM outbox_event WHERE dispatched_at IS NULL AND topic = 'foundation.probe' ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 10",
      );
      for (const row of result.rows) {
        if (stopping) throw new Error('Worker stopping');
        const payload = payloadSchema.parse(row.payload);
        const transaction = client;
        await boss.send(queueName, payload, {
          db: { executeSql: (text, values) => transaction.query(text, values) },
        });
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
