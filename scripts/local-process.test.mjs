import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  localDockerEnvironment,
  runCommand,
  signalTree,
  startProcess,
  webEnvironment,
} from './local-process.mjs';

test('web processes receive no backend secrets or inherited Node injection', () => {
  assert.deepEqual(
    webEnvironment({
      PATH: '/synthetic/bin',
      DATABASE_URL: 'secret',
      WORKER_DATABASE_URL: 'secret',
      MIGRATION_DATABASE_URL: 'secret',
      SESSION_SECRET: 'secret',
      TOTP_KEY: 'secret',
      MAIL_KEY: 'secret',
      POSTGRES_PASSWORD: 'secret',
      NODE_OPTIONS: '--inspect=0.0.0.0',
    }),
    {
      PATH: '/synthetic/bin',
      NODE_ENV: 'development',
      NEXT_TELEMETRY_DISABLED: '1',
    },
  );
});

test('remote Docker overrides are rejected before executing a command', () => {
  assert.throws(
    () =>
      localDockerEnvironment({
        PATH: '/does-not-exist',
        DOCKER_HOST: 'ssh://remote.invalid',
      }),
    /local Unix-socket/,
  );
});

test('a stalled child ignoring SIGTERM is killed within a bounded deadline', async () => {
  const started = Date.now();
  await assert.rejects(
    runCommand(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
      { timeout: 200, grace: 200 },
    ),
    /deadline/,
  );
  assert.ok(Date.now() - started < 3000);
});

test('interruption stops a running child and reports failure', async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 200);
  try {
    await assert.rejects(
      runCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        signal: controller.signal,
        timeout: 3000,
        grace: 200,
      }),
      /failed/,
    );
  } finally {
    clearTimeout(timer);
  }
});

test('partial dev startup failure stops siblings and strips frontend secrets', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aegis-dev-lifecycle-'));
  const evidence = join(directory, 'events');
  const executable = join(directory, 'pnpm');
  writeFileSync(
    executable,
    `#!${process.execPath}\nconst fs = require('node:fs');\nconst web = process.argv.includes('@aegis/web');\nfs.appendFileSync(${JSON.stringify(evidence)}, JSON.stringify({web, secretPresent: Boolean(process.env.DATABASE_URL)}) + '\\n');\nif (process.argv.includes('dev:worker')) setTimeout(() => process.exit(1), 300);\nprocess.on('SIGTERM', () => { fs.appendFileSync(${JSON.stringify(evidence)}, 'stopped\\n'); process.exit(0); });\nsetInterval(() => {}, 1000);\n`,
    { mode: 0o700 },
  );
  try {
    // These cases exercise the supervisor's child-group lifecycle, not the edge.
    // `AEGIS_SKIP_EDGE=1` runs the application trio alone, which is exactly the
    // part under test; the Caddy/Coraza edge itself is covered by `check:edge`
    // and by the browser suite, which address the real edge origin. Without it
    // the supervisor refuses to start for want of `AEGIS_EDGE_TOKEN` before any
    // child exists, and the shim never runs.
    await assert.rejects(
      runCommand(process.execPath, [resolve('scripts/dev.mjs')], {
        env: {
          PATH: directory,
          DATABASE_URL: 'synthetic-secret',
          AEGIS_SKIP_EDGE: '1',
        },
        timeout: 5000,
      }),
      /failed/,
    );
    const events = readFileSync(evidence, 'utf8');
    assert.ok(events.includes('{"web":true,"secretPresent":false}'));
    assert.equal(events.match(/stopped/g)?.length, 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the dev supervisor refuses to start without an edge token instead of silently skipping the edge', () => {
  const directory = mkdtempSync(join(tmpdir(), 'aegis-edge-token-'));
  try {
    writeFileSync(
      join(directory, 'pnpm'),
      `#!${process.execPath}\nprocess.exit(0);\n`,
      { mode: 0o700 },
    );
    const result = spawnSync(process.execPath, [resolve('scripts/dev.mjs')], {
      cwd: directory,
      env: { PATH: directory },
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(result.error, undefined);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /AEGIS_EDGE_TOKEN is required/);
    // The only supported way to run without the edge is the explicit debug flag.
    assert.equal(result.stdout, '');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('failed disposable database startup removes its fixture and releases the lock', () => {
  const directory = mkdtempSync(join(tmpdir(), 'aegis-fixture-cleanup-'));
  const evidence = join(directory, 'docker-events');
  const database =
    'postgresql://synthetic:synthetic@127.0.0.1:55433/aegis_local';
  writeFileSync(
    join(directory, '.env.test'),
    `NODE_ENV=test\nAEGIS_DISPOSABLE_TEST_DATABASE=1\nDATABASE_URL=${database}\nMIGRATION_DATABASE_URL=${database}\nWORKER_DATABASE_URL=${database}\nAEGIS_PRIVATE_FILES_DIR=${join(directory, 'private-files')}\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    join(directory, 'docker'),
    `#!${process.execPath}\nconst args = process.argv.slice(2);\nrequire('node:fs').appendFileSync(${JSON.stringify(evidence)}, JSON.stringify(args) + '\\n');\nif (args[0] === 'context') console.log('unix:///synthetic/docker.sock');\nif (args.includes('up')) process.exit(1);\n`,
    { mode: 0o700 },
  );
  try {
    const result = spawnSync(
      process.execPath,
      [resolve('scripts/test-integration.mjs')],
      {
        cwd: directory,
        env: { PATH: directory },
        encoding: 'utf8',
        timeout: 5000,
      },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    const events = readFileSync(evidence, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.ok(events.some((args) => args.includes('unpause')));
    assert.ok(
      events.some(
        (args) =>
          args.includes('rm') &&
          args.includes('--stop') &&
          args.includes('postgres-test') &&
          args.includes('mailpit-test'),
      ),
    );
    assert.equal(
      existsSync(join(directory, '.local/foundation-test.lock')),
      false,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('repeated supervisor termination signals still drain every child group', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aegis-repeated-signal-'));
  const evidence = join(directory, 'events');
  writeFileSync(
    join(directory, 'pnpm'),
    `#!${process.execPath}\nconst fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(evidence)}, process.pid + '\\n');\nprocess.on('SIGTERM', () => setTimeout(() => { fs.appendFileSync(${JSON.stringify(evidence)}, 'stopped\\n'); process.exit(0); }, 300));\nsetInterval(() => {}, 1000);\n`,
    { mode: 0o700 },
  );
  const child = startProcess(process.execPath, [resolve('scripts/dev.mjs')], {
    PATH: directory,
    // Same reason as the previous case: this proves signal handling drains the
    // child groups, so it runs the application trio without the edge.
    AEGIS_SKIP_EDGE: '1',
  });
  const exited = new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolveExit(code));
  });
  const deadline = setTimeout(() => signalTree(child, 'SIGKILL'), 5000);
  try {
    const startupDeadline = Date.now() + 3000;
    while (
      (!existsSync(evidence) ||
        readFileSync(evidence, 'utf8').trim().split('\n').length < 3) &&
      Date.now() < startupDeadline
    ) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
    assert.equal(readFileSync(evidence, 'utf8').trim().split('\n').length, 3);
    signalTree(child, 'SIGTERM');
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    signalTree(child, 'SIGTERM');
    assert.equal(await exited, 0);
    assert.equal(readFileSync(evidence, 'utf8').match(/stopped/g)?.length, 3);
  } finally {
    clearTimeout(deadline);
    signalTree(child, 'SIGKILL');
    if (existsSync(evidence)) {
      for (const line of readFileSync(evidence, 'utf8').trim().split('\n')) {
        if (/^\d+$/.test(line)) signalTree({ pid: Number(line) }, 'SIGKILL');
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
