import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { PgBoss } from 'pg-boss';
import { Pool } from 'pg';
import { DatabaseService } from '../src/database.service';
import { AuditService } from '../src/audit.service';
import { readEnvironment } from '../src/environment';
import { createQueueWorker, queueName } from '../src/queue';
import { databaseTimeouts } from '../src/database-timeouts';
import { createApplication } from '../src/create-app';

/**
 * Bound on a worker close that happens while PostgreSQL is paused. The worker
 * itself spends up to 6 s waiting for an in-flight dispatch and then up to 5 s
 * in pg-boss's graceful stop, so its own worst case is 11 s; measured at 9.85 s
 * locally. A 12 s deadline left under a second of margin and did fail on a
 * loaded CI runner, so this is deliberately the worker's budget plus margin
 * rather than a second opinion about it.
 */
const SHUTDOWN_DEADLINE_MS = 20_000;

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

async function checkFailedStartup(command: string) {
  const child = spawn('pnpm', ['--filter', '@aegis/api', command], {
    cwd: resolve(__dirname, '../../..'),
    env: process.env,
    stdio: 'ignore',
    detached: true,
  });
  const terminate = () => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (!(
        error instanceof Error &&
        'code' in error &&
        error.code === 'ESRCH'
      ))
        throw error;
    }
  };
  const deadline = setTimeout(terminate, 10000);
  try {
    const code = await new Promise<number | null>((resolveExit, reject) => {
      child.once('error', reject);
      child.once('exit', resolveExit);
    });
    assert.equal(
      code,
      1,
      `${command} must propagate failed startup rather than watch indefinitely`,
    );
  } finally {
    clearTimeout(deadline);
    terminate();
  }
}

async function main() {
  const environment = readEnvironment();
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    environment.NODE_ENV !== 'test' ||
    new URL(environment.DATABASE_URL).port !== '55433'
  )
    throw new Error('Disposable test database required');
  if (
    process.env.DOCKER_HOST &&
    !process.env.DOCKER_HOST.startsWith('unix:///')
  )
    throw new Error('Local Docker socket required');
  const contextHost = runDocker([
    'context',
    'inspect',
    '--format',
    '{{.Endpoints.docker.Host}}',
  ]);
  const dockerHost = process.env.DOCKER_HOST || contextHost;
  if (!dockerHost.startsWith('unix:///'))
    throw new Error('Local Docker socket required');
  process.env.DOCKER_HOST = dockerHost;
  delete process.env.DOCKER_CONTEXT;
  const pool = new Pool({
    connectionString: environment.WORKER_DATABASE_URL,
    ...databaseTimeouts,
  });
  const admin = new Pool({
    connectionString: environment.MIGRATION_DATABASE_URL,
    ...databaseTimeouts,
  });
  const database = new DatabaseService();
  const sender = new PgBoss({
    connectionString: environment.WORKER_DATABASE_URL,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    ...databaseTimeouts,
  });
  sender.on('error', () =>
    console.error('Queue probe encountered a database error.'),
  );
  let worker: Awaited<ReturnType<typeof createQueueWorker>> | undefined;
  let runtime: Awaited<ReturnType<typeof createApplication>> | undefined;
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
    const person = await new AuditService(database).createSyntheticPerson(
      'Synthetic queue probe',
    );
    await admin.query(
      'REVOKE UPDATE (dispatched_at) ON outbox_event FROM aegis_worker',
    );
    try {
      worker = await createQueueWorker();
      await worker.dispatch();
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int AS count FROM pgboss.job WHERE data->>'personId' = $1",
            [person.id],
          )
        ).rows[0].count,
        0,
        'Failed dispatch marking must roll back the actual dispatcher enqueue',
      );
      assert.equal(
        await database.outboxEvent.count({
          where: { dedupeKey: `person:${person.id}`, dispatchedAt: null },
        }),
        1,
        'Failed dispatch must leave the outbox event pending',
      );
      assert.equal(
        (
          await pool.query(
            'SELECT count(*)::int AS count FROM worker_receipt WHERE person_id = $1',
            [person.id],
          )
        ).rows[0].count,
        0,
      );
    } finally {
      await admin.query(
        'GRANT UPDATE (dispatched_at) ON outbox_event TO aegis_worker',
      );
    }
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
    runtime = await createApplication();
    await runtime.application.listen(0, '127.0.0.1');
    const address = runtime.application.getHttpServer().address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = `http://127.0.0.1:${address.port}/api`;
    const session = await fetch(`${baseUrl}/local-probe/csrf`);
    assert.equal(session.status, 200);
    const cookie = session.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    assert.equal((await fetch(`${baseUrl}/health/ready`)).status, 200);
    let closeDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      runDocker(['pause', container]);
      const responses = await Promise.all([
        fetch(`${baseUrl}/health/ready`, {
          signal: AbortSignal.timeout(10000),
        }),
        fetch(`${baseUrl}/local-probe/csrf`, {
          headers: { cookie },
          signal: AbortSignal.timeout(10000),
        }),
      ]);
      assert.equal(
        responses[0].status,
        503,
        'Readiness must fail within the API query deadline',
      );
      assert.equal(
        responses[1].status,
        500,
        'Session reads must fail within the session query deadline',
      );
      assert.deepEqual(await responses[1].json(), { status: 'unavailable' });
      await runtime.close();
      runtime = undefined;
      const startupStarted = Date.now();
      await assert.rejects(
        createApplication(),
        'API initialization must fail while PostgreSQL is paused',
      );
      assert.ok(
        Date.now() - startupStarted < 10000,
        'Partial API startup must clean up within its connection deadline',
      );
      for (const command of ['dev', 'dev:worker']) {
        await checkFailedStartup(command);
      }
      const query = worker.boss.getQueue(queueName).then(
        () => true,
        () => false,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      const started = Date.now();
      // Take the handle out of `worker` before awaiting so the cleanup below
      // cannot close it a second time. A second `close()` ends an already-ended
      // pool and rejects, which used to mask this timeout when it fired.
      const closing = worker;
      worker = undefined;
      // The loser of the race keeps running. Swallow its rejection here so a
      // timed-out close cannot surface later as an unhandled rejection that
      // says nothing, and report the deadline as an assertion so its fixed
      // message survives the sanitised error printer below.
      const closed = closing.close();
      closed.catch(() => undefined);
      await Promise.race([
        closed,
        new Promise<never>((_resolve, reject) => {
          closeDeadlineTimer = setTimeout(
            () =>
              reject(
                new assert.AssertionError({
                  message: 'Worker shutdown exceeded outage deadline',
                }),
              ),
            SHUTDOWN_DEADLINE_MS,
          );
        }),
      ]);
      assert.equal(
        await query,
        false,
        'A stalled established query must time out client-side',
      );
      assert.ok(
        Date.now() - started < SHUTDOWN_DEADLINE_MS,
        'Worker close must finish before the database resumes',
      );
    } finally {
      if (closeDeadlineTimer) clearTimeout(closeDeadlineTimer);
      runDocker(['unpause', container]);
    }
    console.log(
      'PASS: pg-boss and actual-dispatcher rollback, duplicate-safe outbox delivery, abandoned-job recovery, blocked-dispatch shutdown, API/session outage deadlines, partial API startup cleanup, API/worker command failure propagation and paused-database worker query/close timeouts.',
    );
  } finally {
    // Close each resource by name so a failure says which one leaked. The
    // rejection reason is never printed: it can carry a connection string.
    const resources: [string, Promise<unknown> | undefined][] = [
      ['worker', worker?.close()],
      ['runtime', runtime?.close()],
      ['sender', sender.stop()],
      ['database', database.$disconnect()],
      ['pool', pool.end()],
      ['admin', admin.end()],
    ];
    const cleanup = await Promise.allSettled(
      resources.map(([, closing]) => closing ?? Promise.resolve()),
    );
    const leftover = resources
      .filter((_, index) => cleanup[index]!.status === 'rejected')
      .map(([name]) => name);
    assert.deepEqual(leftover, [], 'All queue probe resources must close');
  }
}

void main().catch((error: unknown) => {
  console.error('Local queue compatibility probe failed.');
  // Assertion messages are fixed strings written in this file; any other error
  // could carry a connection string, so only its class is printed.
  console.error(
    error instanceof assert.AssertionError
      ? error.message
      : `Unexpected ${error instanceof Error ? error.name : typeof error}`,
  );
  process.exitCode = 1;
});
