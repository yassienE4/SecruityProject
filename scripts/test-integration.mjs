import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { localDockerEnvironment, runCommand } from './local-process.mjs';
import { awaitFreshSignatures } from './clamd-probe.mjs';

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
const clamavContainer = 'aegis-issue13-clamav-test';
const privateFilesDirectory = process.env.AEGIS_PRIVATE_FILES_DIR;
try {
  if (!privateFilesDirectory)
    throw new Error('AEGIS_PRIVATE_FILES_DIR must be set for the test run.');
  // The private-file store writes outside the repository in the labelled
  // plaintext exception, so the runner owns the directory lifecycle: a leftover
  // from a crashed run is removed rather than silently reused, and the
  // directory is erased again on every exit path.
  rmSync(privateFilesDirectory, { recursive: true, force: true });
  mkdirSync(privateFilesDirectory, { recursive: true, mode: 0o700 });
  const existing = spawnSync(
    'docker',
    [...compose, 'ps', '--all', '--quiet', 'postgres-test', 'mailpit-test'],
    { env: environment, encoding: 'utf8', timeout: 10000 },
  );
  if (existing.status !== 0 || existing.stdout.trim())
    throw new Error(
      'Disposable database must not already exist; another run or stale fixture needs review.',
    );
  const existingClam = spawnSync(
    'docker',
    ['ps', '--all', '--quiet', '--filter', `name=^${clamavContainer}$`],
    { env: environment, encoding: 'utf8', timeout: 10000 },
  );
  if (existingClam.status !== 0 || existingClam.stdout.trim())
    throw new Error(
      'Disposable ClamAV container must not already exist; another run or stale fixture needs review.',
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
      '120',
      'postgres-test',
      'mailpit-test',
    ],
    150000,
  );
  // ClamAV is started on its own because the first signature load can take
  // several minutes and would otherwise eat the database readiness budget.
  await run(
    'docker',
    [...compose, 'up', '-d', '--wait', '--wait-timeout', '420', 'clamav-test'],
    450000,
  );
  // Prove the published loopback port answers the real clamd protocol, force a
  // signature reload and require the daemon's own build stamp to be inside the
  // window the application enforces. A healthy container with a broken port map
  // or a stale database would otherwise look like a scanner outage and silently
  // weaken the evidence.
  await awaitFreshSignatures({
    host: '127.0.0.1',
    port: Number(process.env.AEGIS_CLAMD_PORT ?? 58312),
    maxSignatureAgeHours: Number(
      process.env.AEGIS_CLAMD_MAX_SIGNATURE_AGE_HOURS ?? 48,
    ),
  });
  await run('pnpm', ['--filter', '@aegis/api', 'db:migrate'], 90000);
  await run('pnpm', ['db:seed'], 30000);
  // The migration set is always applied to empty tables here, so the legacy
  // copy statements would never meet a real old-format row. This probe rebuilds
  // the two legacy shapes that used to violate the new constraints and rolls
  // the whole thing back.
  await run(
    'pnpm',
    [
      '--filter',
      '@aegis/api',
      'exec',
      'tsx',
      'scripts/check-notification-migration.ts',
    ],
    60000,
  );
  const runDemo = () =>
    runCommand(
      'pnpm',
      [
        '--filter',
        '@aegis/api',
        'exec',
        'node',
        '--experimental-vm-modules',
        'node_modules/jest/bin/jest.js',
        '--runInBand',
        '--runTestsByPath',
        'test/integration/demo-seed.spec.ts',
      ],
      {
        env: { ...environment, AEGIS_SYNTHETIC_DEMO: '1' },
        signal: controller.signal,
        timeout: 360000,
      },
    );
  // `--spec=test/integration/x.spec.ts` runs one integration file (with
  // `--browser`, one Playwright file) against the same disposable stack, for the
  // red/green loop. The full gate is unchanged.
  const spec = process.argv
    .find((argument) => argument.startsWith('--spec='))
    ?.slice('--spec='.length);
  if (process.argv.includes('--demo-only')) {
    await runDemo();
  } else if (spec && process.argv.includes('--browser')) {
    await run('pnpm', ['exec', 'playwright', 'test', spec], 300000);
  } else if (spec) {
    await run(
      'pnpm',
      [
        '--filter',
        '@aegis/api',
        'exec',
        'node',
        '--experimental-vm-modules',
        'node_modules/jest/bin/jest.js',
        '--runInBand',
        '--runTestsByPath',
        spec,
      ],
      600000,
    );
  } else if (process.argv.includes('--browser')) {
    await run('pnpm', ['exec', 'playwright', 'test'], 300000);
  } else {
    await run(
      'pnpm',
      [
        '--filter',
        '@aegis/api',
        'test:integration',
        '--testPathIgnorePatterns=demo-seed.spec',
      ],
      600000,
    );
    await run(
      'pnpm',
      ['--filter', '@aegis/api', 'exec', 'tsx', 'scripts/check-queue.ts'],
      120000,
    );
    // The demo is a separate operator dataset. Give its API acceptance test a
    // fresh database, so no neutral fixture is renamed or made scenario-specific.
    await run(
      'docker',
      [...compose, 'rm', '--stop', '--force', 'postgres-test'],
      60000,
    );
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
      ],
      150000,
    );
    await run('pnpm', ['--filter', '@aegis/api', 'db:migrate'], 90000);
    await run('pnpm', ['db:seed'], 30000);
    rmSync(privateFilesDirectory, { recursive: true, force: true });
    mkdirSync(privateFilesDirectory, { recursive: true, mode: 0o700 });
    await runDemo();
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
      [
        ...compose,
        'rm',
        '--stop',
        '--force',
        'postgres-test',
        'mailpit-test',
        'clamav-test',
      ],
      { env: environment, timeout: 60000 },
    ).catch(() => {
      process.exitCode = 1;
    });
  }
  // A container that escaped compose labels (a killed compose run) is removed
  // by name so the next ticket cannot inherit a live scanner. The named
  // signature volume is deliberately kept: it is a read-only cache of the
  // vendor's signature database that freshclam refreshes at start, and deleting
  // it would add a multi-minute download to every run. Anything the tests
  // created — database, mail sink, scanner process, uploaded bytes — is
  // removed.
  await runCommand('docker', ['rm', '--force', clamavContainer], {
    env: environment,
    timeout: 30000,
  }).catch(() => undefined);
  rmSync(privateFilesDirectory, { recursive: true, force: true });
  rmSync(lock, { recursive: true });
}
