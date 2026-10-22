import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { localDockerEnvironment, runCommand } from './local-process.mjs';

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
  ) {
    throw new Error(
      'Integration tests require the dedicated disposable database on 127.0.0.1:55433.',
    );
  }
}
if (
  process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
  process.env.NODE_ENV !== 'test'
) {
  throw new Error('Disposable database marker and test mode required.');
}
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
const lock = '.local/foundation-test.lock';
mkdirSync(lock);
let ownsDatabase = false;
try {
  const existing = spawnSync(
    'docker',
    [...compose, 'ps', '--all', '--quiet', 'postgres-test', 'mailpit-test'],
    { env: environment, encoding: 'utf8', timeout: 10000 },
  );
  if (existing.status !== 0 || existing.stdout.trim())
    throw new Error(
      'Disposable database must not already exist; another run or stale fixture needs review.',
    );
  ownsDatabase = true;
  const run = (command, args, timeout) =>
    runCommand(command, args, {
      env: environment,
      signal: controller.signal,
      timeout,
    });
  await run(
    'docker',
    [
      ...compose,
      'up',
      '-d',
      '--wait',
      '--wait-timeout',
      '60',
      'postgres-test',
      'mailpit-test',
    ],
    90000,
  );
  await run('pnpm', ['--filter', '@aegis/api', 'db:migrate'], 90000);
  await run('pnpm', ['--filter', '@aegis/api', 'db:migrate'], 90000);
  await run('pnpm', ['db:seed'], 30000);
  if (process.argv.includes('--browser')) {
    await run('pnpm', ['exec', 'playwright', 'test'], 180000);
  } else {
    await run('pnpm', ['--filter', '@aegis/api', 'test:integration'], 180000);
    await run(
      'pnpm',
      ['--filter', '@aegis/api', 'exec', 'tsx', 'scripts/check-queue.ts'],
      120000,
    );
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (ownsDatabase) {
    await runCommand('docker', [...compose, 'unpause', 'postgres-test'], {
      env: environment,
      timeout: 10000,
    }).catch(() => undefined);
    await runCommand(
      'docker',
      [...compose, 'rm', '--stop', '--force', 'postgres-test', 'mailpit-test'],
      { env: environment, timeout: 30000 },
    ).catch(() => {
      process.exitCode = 1;
    });
  }
  rmSync(lock, { recursive: true });
}
