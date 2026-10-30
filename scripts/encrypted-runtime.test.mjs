import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const repositoryRoot = resolve(import.meta.dirname, '..');
const fixture = resolve(
  repositoryRoot,
  'infra/encrypted/key-custody-fixture.mjs',
);
const summarise = resolve(
  repositoryRoot,
  'infra/encrypted/stage-summarise.cjs',
);
const record = resolve(repositoryRoot, 'infra/encrypted/stage-record.cjs');
const rehearsal = resolve(
  repositoryRoot,
  'infra/encrypted/rehearse-encrypted-runtime.sh',
);

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 60000,
    ...options,
  });
}

test('key-custody fixture proves rotation, restore and refusal without leaking material', () => {
  const directory = mkdtempSync(join(tmpdir(), 'aegis-custody-'));
  try {
    const result = run(process.execPath, [fixture, join(directory, 'work')]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /13\/13 custody-fixture steps passed/);
    // No synthetic key material and no leftover recovery copy in the checkout.
    assert.doesNotMatch(result.stdout, /1{64}|2{64}|3{64}|5{64}|6{64}/);
    assert.equal(existsSync(join(directory, 'work')), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('stage recorder and summariser fail closed on a mismatch', () => {
  const directory = mkdtempSync(join(tmpdir(), 'aegis-stage-'));
  const report = join(directory, 'report.jsonl');
  try {
    writeFileSync(report, '');
    assert.equal(
      run(process.execPath, [record, report, 'accepted', 'ok', 'ok', 'detail'])
        .status,
      0,
    );
    // A mismatch must not abort the run, so cleanup still happens.
    const mismatch = run(process.execPath, [
      record,
      report,
      'refused',
      'refused',
      'accepted',
      '',
    ]);
    assert.equal(mismatch.status, 0);
    assert.match(mismatch.stderr, /stage-mismatch refused/);

    const summary = run(process.execPath, [summarise, report]);
    assert.equal(summary.status, 1);
    assert.match(summary.stdout, /PASS {2}accepted/);
    assert.match(summary.stdout, /FAIL {2}refused/);
    assert.match(summary.stdout, /1\/2 stages passed/);

    // A clean report exits zero.
    writeFileSync(report, '');
    run(process.execPath, [record, report, 'accepted', 'ok', 'ok', '']);
    assert.equal(run(process.execPath, [summarise, report]).status, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('rehearsal script refuses to run without a local Unix-socket Docker daemon', () => {
  // A remote/absent daemon must fail before anything privileged is created. The
  // script does not special-case this; it simply cannot build the image. The
  // target is a closed loopback port rather than a TEST-NET address because a
  // filtered network turns TEST-NET into a multi-minute connect timeout, while a
  // closed port refuses immediately and deterministically on every host. Both
  // are non-Unix-socket daemons, which is what this guard is about.
  const directory = mkdtempSync(join(tmpdir(), 'aegis-rehearsal-'));
  try {
    const result = run('bash', [rehearsal], {
      env: {
        PATH: process.env.PATH,
        AEGIS_OUTPUT_DIR: directory,
        AEGIS_RUN_ID: 'guard-test',
        DOCKER_HOST: 'tcp://127.0.0.1:9',
        HOME: process.env.HOME,
      },
      timeout: 30000,
    });
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr + result.stdout,
      /docker|Cannot connect|refused/i,
    );
    assert.equal(
      existsSync(join(directory, 'encrypted-rehearsal-guard-test.jsonl')),
      false,
    );
    // The script must not have created a data directory on this machine.
    assert.equal(existsSync(join(directory, 'aegis-data')), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('rehearsal and compose wiring avoid destructive host commands', () => {
  const stageScript = readFileSync(
    resolve(repositoryRoot, 'infra/encrypted/stages.sh'),
    'utf8',
  );
  // Every destructive volume command must target a value derived inside the
  // container, never a bare device or a host path.
  for (const line of stageScript.split('\n')) {
    const destructive =
      /(cryptsetup (luksFormat|luksOpen|close)|mkfs\.|mount |umount )/;
    if (!destructive.test(line) || line.trimStart().startsWith('#')) continue;
    assert.doesNotMatch(
      line,
      /\s(\/dev\/sd[a-z]|\/dev\/nvme|\/dev\/disk)/,
      `host block device in rehearsal: ${line}`,
    );
  }
  const compose = readFileSync(
    resolve(repositoryRoot, 'infra/encrypted/compose.encrypted.yml'),
    'utf8',
  );
  // The data root must be mandatory, with no silent plaintext default.
  assert.match(compose, /\$\{AEGIS_DATA_ROOT:\?/);
  assert.doesNotMatch(compose, /\$\{AEGIS_DATA_ROOT:-/);
  const mode = statSync(rehearsal).mode;
  assert.ok(mode & 0o100, 'rehearsal script must be executable');
});
