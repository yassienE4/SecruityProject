import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  localDockerEnvironment,
  runCommand,
  signalTree,
  startProcess,
} from './local-process.mjs';
import { edgeContainer, stopEdge } from './edge-lifecycle.mjs';
import { observationsSoFar, runIntegratedChecks } from './edge-checks.mjs';

/**
 * `pnpm check:edge` — the integrated local edge run.
 *
 * This owns the whole stack rather than borrowing a running one:
 *
 *   1. the disposable PostgreSQL fixture is started (fixed loopback ports, so
 *      the whole command must run under the machine-wide test lock),
 *   2. migrations and the synthetic seed are applied,
 *   3. `scripts/dev.mjs` starts the pinned Caddy/Coraza container on :3000 and
 *      the real Next.js (:3100) → NestJS (:3001) application behind it,
 *   4. `scripts/edge-checks.mjs` drives legitimate, authentication, upload and
 *      attack traffic through that origin,
 *   5. everything this run created is removed on every exit path.
 *
 * It deliberately does not start ClamAV: an accepted upload is `PENDING` until
 * a scanner settles it, so the transport/WAF assertions need no scanner and the
 * command stays minutes rather than tens-of-minutes long. Scanner behaviour is
 * #13's evidence, not this ticket's.
 *
 * Nothing here proves public certificate issuance, a real host or external
 * IPv4/IPv6 exposure; those need an authorized host and are recorded as open in
 * `docs/security/edge-integration-evidence.md`.
 */

process.loadEnvFile('.env.test');
for (const key of [
  'DATABASE_URL',
  'MIGRATION_DATABASE_URL',
  'WORKER_DATABASE_URL',
]) {
  const url = new URL(process.env[key]);
  if (
    url.hostname !== '127.0.0.1' ||
    url.port !== '55433' ||
    url.pathname !== '/aegis_local' ||
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.search !== '' ||
    url.hash !== ''
  )
    throw new Error(
      'Edge checks require the dedicated disposable database on 127.0.0.1:55433.',
    );
}
if (
  process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
  process.env.NODE_ENV !== 'test'
)
  throw new Error('Disposable database marker and test mode required.');
const token = process.env.AEGIS_EDGE_TOKEN;
if (!token) throw new Error('AEGIS_EDGE_TOKEN is required (run local:setup).');

const environment = localDockerEnvironment();
Object.assign(process.env, environment);
delete process.env.DOCKER_CONTEXT;

const compose = [
  'compose',
  '--env-file',
  '.env.test',
  '-f',
  'compose.local.yml',
  '--profile',
  'test',
];
const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => controller.abort());

mkdirSync('.local', { recursive: true });
const lock = '.local/edge-check.lock';
const privateFilesDirectory = process.env.AEGIS_PRIVATE_FILES_DIR;
let ownsFixtures = false;
let stack;

const run = (command, args, timeout) =>
  runCommand(command, args, {
    env: environment,
    signal: controller.signal,
    timeout,
  });

function fail(message) {
  throw new Error(message);
}

/**
 * Wait until the application answers through the edge.
 *
 * Next.js in development compiles a route on first request, so the first
 * `/api/health/live` can take tens of seconds. The edge answering is not
 * enough: the readiness condition is the application's own payload, and a
 * 502 from the edge means Next is not up yet.
 */
async function waitForApplication(limitMs = 240000) {
  const deadline = Date.now() + limitMs;
  let last = 'no response';
  while (Date.now() < deadline) {
    // A supervised child that already exited can never become ready, so waiting
    // out the full budget only delays the real error. `startProcess` sets
    // `exitCode` once any child exits.
    if (stack?.exitCode !== null && stack?.exitCode !== undefined)
      throw new Error(
        `The application stack exited with code ${stack.exitCode} before it was ready (${last}). See the dev.mjs output above.`,
      );
    try {
      // Loopback only.
      // nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request
      const answer = await fetch('http://127.0.0.1:3000/api/health/live', {
        signal: AbortSignal.timeout(5000),
      });
      if (answer.status === 200 && (await answer.json()).status === 'ok')
        return;
      last = `status ${answer.status}`;
    } catch (error) {
      last = String(error);
    }
    await new Promise((done) => setTimeout(done, 1500));
  }
  throw new Error(
    `The application never became ready through the edge (${last}). Check the dev.mjs output above.`,
  );
}

try {
  if (!privateFilesDirectory)
    fail('AEGIS_PRIVATE_FILES_DIR must be set for the edge run.');
  mkdirSync(lock, { recursive: false });
  // A stale edge container would hold the intended origin port and could serve
  // a different configuration, so it is treated as an error rather than reused.
  const staleEdge = spawnSync(
    'docker',
    ['ps', '--all', '--quiet', '--filter', `name=^${edgeContainer}$`],
    { env: environment, encoding: 'utf8', timeout: 10000 },
  );
  if (staleEdge.status !== 0 || staleEdge.stdout.trim())
    fail(
      `The edge container ${edgeContainer} already exists. Another run may be active; remove it deliberately rather than reusing it.`,
    );
  const existing = spawnSync(
    'docker',
    [...compose, 'ps', '--all', '--quiet', 'postgres-test'],
    { env: environment, encoding: 'utf8', timeout: 10000 },
  );
  if (existing.status !== 0 || existing.stdout.trim())
    fail(
      'Disposable database must not already exist; another run or stale fixture needs review.',
    );
  rmSync(privateFilesDirectory, { recursive: true, force: true });
  mkdirSync(privateFilesDirectory, { recursive: true, mode: 0o700 });

  ownsFixtures = true;
  await run(
    'docker',
    [
      ...compose,
      'up',
      '-d',
      '--wait',
      '--wait-timeout',
      '120',
      'postgres-test',
      'mailpit-test',
    ],
    150000,
  );
  await run('pnpm', ['--filter', '@aegis/api', 'db:migrate'], 90000);
  await run('pnpm', ['db:seed'], 30000);

  // The stack owns the edge, so a crash in any child leaves the container for
  // `finally` below rather than silently holding :3000.
  stack = startProcess('node', ['scripts/dev.mjs'], {
    ...process.env,
    NODE_ENV: 'test',
    APP_MODE: 'local',
    API_PORT: '3001',
    APP_ORIGIN: 'http://127.0.0.1:3000',
    TRUSTED_PROXY_ADDRESSES: process.env.TRUSTED_PROXY_ADDRESSES ?? '127.0.0.1',
    AEGIS_EDGE_TOKEN: token,
    AEGIS_DISPOSABLE_TEST_DATABASE: '1',
  });

  await waitForApplication();
  const result = await runIntegratedChecks({ token });
  console.log(
    JSON.stringify(
      {
        status: 'passed',
        origin: 'http://127.0.0.1:3000',
        observations: result.observations,
        measuredUploadBytes: result.measuredUploadBytes,
        uploadOverheadBytes: result.uploadOverheadBytes,
        payloadDigests: result.payloadDigests,
        directBindings: result.directBindings,
        edgeImage: result.edgeImage,
        observed: observationsSoFar().length,
      },
      null,
      2,
    ),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  if (stack) {
    signalTree(stack, 'SIGTERM');
    await new Promise((done) => setTimeout(done, 3000));
    signalTree(stack, 'SIGKILL');
  }
  // Unconditional: a container that failed to stop would hold the shared
  // origin port and block every other agent's run.
  stopEdge();
  if (ownsFixtures) {
    await runCommand(
      'docker',
      [...compose, 'rm', '--stop', '--force', 'postgres-test', 'mailpit-test'],
      { env: environment, timeout: 60000 },
    ).catch(() => {
      process.exitCode = 1;
    });
  }
  if (privateFilesDirectory)
    rmSync(privateFilesDirectory, { recursive: true, force: true });
  rmSync(lock, { recursive: true, force: true });
  rmSync(resolve('.local/edge-integrated'), { recursive: true, force: true });
}
