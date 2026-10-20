import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { PgBoss } from 'pg-boss';
import { Pool } from 'pg';
import { DatabaseService } from '../src/database.service';
import { AuditService } from '../src/audit.service';
import { readEnvironment } from '../src/environment';
import { createQueueWorker, queueName } from '../src/queue';

function runDocker(args: string[]) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(
    result.status,
    0,
    'Disposable database Docker operation must succeed',
  );
  return result.stdout.trim();
}

async function main() {
  const environment = readEnvironment();
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    new URL(environment.DATABASE_URL).port !== '55433'
  )
    throw new Error('Disposable test database required');
  const pool = new Pool({ connectionString: environment.WORKER_DATABASE_URL });
  const admin = new Pool({
    connectionString: environment.MIGRATION_DATABASE_URL,
  });
  const database = new DatabaseService();
  const sender = new PgBoss({
    connectionString: environment.WORKER_DATABASE_URL,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
  });
  sender.on('error', () =>
    console.error('Queue probe encountered a database error.'),
  );
  let worker: Awaited<ReturnType<typeof createQueueWorker>> | undefined;
  try {
    await sender.start();
    const transaction = await pool.connect();
    const rolledBackPerson = randomUUID();
    try {
      await transaction.query('BEGIN');
      await sender.send(
        queueName,
        { personId: rolledBackPerson },
        {
          db: { executeSql: (text, values) => transaction.query(text, values) },
        },
      );
      await transaction.query('ROLLBACK');
    } finally {
      transaction.release();
    }
    const rolledBackJobs = await pool.query(
      "SELECT count(*)::int AS count FROM pgboss.job WHERE data->>'personId' = $1",
      [rolledBackPerson],
    );
    assert.equal(rolledBackJobs.rows[0].count, 0);
    worker = await createQueueWorker();
    const person = await new AuditService(database).createSyntheticPerson(
      'Synthetic queue probe',
    );
    await worker.dispatch();
    await sender.send(queueName, { personId: person.id });
    const deadline = Date.now() + 15000;
    let receipts = 0;
    while (Date.now() < deadline) {
      receipts = (
        await pool.query(
          'SELECT count(*)::int AS count FROM worker_receipt WHERE person_id = $1',
          [person.id],
        )
      ).rows[0].count;
      const jobs = await pool.query(
        "SELECT count(*)::int AS count FROM pgboss.job WHERE data->>'personId' = $1 AND state = 'completed'",
        [person.id],
      );
      if (receipts === 1 && jobs.rows[0].count >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.equal(receipts, 1);
    assert.equal(
      await database.outboxEvent.count({
        where: {
          dedupeKey: `person:${person.id}`,
          dispatchedAt: { not: null },
        },
      }),
      1,
    );
    const completed = await pool.query(
      "SELECT count(*)::int AS count FROM pgboss.job WHERE data->>'personId' = $1 AND state = 'completed'",
      [person.id],
    );
    assert.ok(
      completed.rows[0].count >= 2,
      'Both duplicate jobs must finish with one durable receipt',
    );
    await worker.close();
    worker = undefined;
    const abandonedId = await sender.send(
      queueName,
      { personId: person.id },
      { expireInSeconds: 1, retryLimit: 2, retryDelay: 0 },
    );
    const abandoned = await sender.fetch(queueName);
    assert.equal(abandoned[0]?.id, abandonedId);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    worker = await createQueueWorker();
    const recoveryDeadline = Date.now() + 15000;
    let recovered = false;
    while (Date.now() < recoveryDeadline) {
      const result = await pool.query(
        'SELECT state, retry_count FROM pgboss.job WHERE id = $1',
        [abandonedId],
      );
      if (
        result.rows[0]?.state === 'completed' &&
        result.rows[0]?.retry_count >= 1
      ) {
        recovered = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.equal(
      recovered,
      true,
      'An abandoned active job must expire and retry after worker restart',
    );
    assert.equal(
      (
        await pool.query(
          'SELECT count(*)::int AS count FROM worker_receipt WHERE person_id = $1',
          [person.id],
        )
      ).rows[0].count,
      1,
    );
    const locker = await admin.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('LOCK TABLE outbox_event IN ACCESS EXCLUSIVE MODE');
      const dispatch = worker.dispatch();
      await new Promise((resolve) => setTimeout(resolve, 100));
      const started = Date.now();
      await worker.close();
      worker = undefined;
      await dispatch;
      assert.ok(
        Date.now() - started < 12000,
        'Worker shutdown must stay bounded while dispatch is blocked',
      );
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
    }
    const container = 'aegis-local-postgres-test-1';
    assert.equal(
      runDocker([
        'inspect',
        container,
        '--format',
        '{{index .Config.Labels "com.docker.compose.project"}}',
      ]),
      'aegis-local',
    );
    assert.equal(
      runDocker([
        'inspect',
        container,
        '--format',
        '{{index .Config.Labels "com.docker.compose.service"}}',
      ]),
      'postgres-test',
    );
    worker = await createQueueWorker();
    let closeDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      runDocker(['pause', container]);
      const query = worker.boss.getQueue(queueName).then(
        () => true,
        () => false,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      const started = Date.now();
      await Promise.race([
        worker.close(),
        new Promise<never>((_resolve, reject) => {
          closeDeadlineTimer = setTimeout(
            () => reject(new Error('Worker shutdown exceeded outage deadline')),
            12000,
          );
        }),
      ]);
      worker = undefined;
      assert.equal(
        await query,
        false,
        'A stalled established query must time out client-side',
      );
      assert.ok(
        Date.now() - started < 12000,
        'Worker close must finish before the database resumes',
      );
    } finally {
      if (closeDeadlineTimer) clearTimeout(closeDeadlineTimer);
      runDocker(['unpause', container]);
    }
    console.log(
      'PASS: pg-boss transaction rollback, duplicate-safe outbox delivery, abandoned-job recovery, blocked-dispatch shutdown and paused-database query/close timeouts.',
    );
  } finally {
    const cleanup = await Promise.allSettled([
      worker?.close(),
      sender.stop(),
      database.$disconnect(),
      pool.end(),
      admin.end(),
    ]);
    assert.ok(
      cleanup.every((result) => result.status === 'fulfilled'),
      'All queue probe resources must close',
    );
  }
}

void main().catch(() => {
  console.error('Local queue compatibility probe failed.');
  process.exitCode = 1;
});
