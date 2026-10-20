import { spawnSync } from 'node:child_process';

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
if (process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1')
  throw new Error('Disposable database marker missing.');

function run(command, args) {
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    env: process.env,
  });
  if (result.error || result.status !== 0)
    throw new Error(`Local check failed: ${command}`);
}

const compose = [
  'compose',
  '--env-file',
  '.env.test',
  '-f',
  'compose.local.yml',
  '--profile',
  'test',
];
try {
  run('docker', [...compose, 'up', '-d', '--wait', 'postgres-test']);
  run('pnpm', ['--filter', '@aegis/api', 'db:migrate']);
  run('pnpm', ['--filter', '@aegis/api', 'test:integration']);
  run('pnpm', [
    '--filter',
    '@aegis/api',
    'exec',
    'tsx',
    'scripts/check-queue.ts',
  ]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  spawnSync('docker', [...compose, 'unpause', 'postgres-test'], {
    stdio: 'ignore',
    env: process.env,
  });
  const cleanup = spawnSync(
    'docker',
    [...compose, 'rm', '--stop', '--force', 'postgres-test'],
    { stdio: 'inherit', env: process.env },
  );
  if (cleanup.status !== 0) process.exitCode = 1;
}
