import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

const checker = resolve('scripts/check-evidence.mjs');
const manifestPath = 'docs/security/evidence-artifacts.sha256';
const digest = (text) => createHash('sha256').update(text).digest('hex');

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'check-evidence-'));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

function run(root, ...args) {
  const result = spawnSync(
    process.execPath,
    [checker, '--root', root, ...args],
    {
      encoding: 'utf8',
    },
  );
  return { status: result.status, output: result.stdout + result.stderr };
}

const row = (artifact) =>
  `| Check | Result | Artifact |\n| --- | --- | --- |\n| \`pnpm test\` | passed | ${artifact} |\n`;

test('fails on a cited artifact that is neither on disk nor recorded', () => {
  const root = fixture({
    'docs/security/slice-evidence.md': row('`.local/issue-9-unit.log`'),
  });
  try {
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.output, /slice-evidence\.md/);
    assert.match(result.output, /\.local\/issue-9-unit\.log/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('expands brace citations and names only the missing member', () => {
  const root = fixture({
    'docs/security/slice-evidence.md': row('`.local/issue-9-{unit,build}.log`'),
    [manifestPath]: `${digest('unit')}  .local/issue-9-unit.log\n`,
  });
  try {
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.output, /\.local\/issue-9-build\.log/);
    assert.doesNotMatch(result.output, /issue-9-unit\.log/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('passes from the manifest alone when the ignored files are absent, as in CI', () => {
  const root = fixture({
    'docs/security/slice-evidence.md': row(
      '`.local/issue-9-unit.log`; ignored `.local/issue-9-*` logs',
    ),
    'docs/security/other.md': row('`.local/not-evidence.log`'),
    [manifestPath]: `${digest('unit')}  .local/issue-9-unit.log\n`,
  });
  try {
    const result = run(root);
    assert.equal(result.status, 0, result.output);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fails when a present artifact no longer matches its recorded digest', () => {
  const root = fixture({
    'docs/security/slice-evidence.md': row('`.local/issue-9-unit.log`'),
    '.local/issue-9-unit.log': 'rewritten',
    [manifestPath]: `${digest('original')}  .local/issue-9-unit.log\n`,
  });
  try {
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.output, /does not match/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('accepts a declared lost artifact only with a recorded recapture', () => {
  const evidence = row(
    '`.local/issue-9-unit.log` (not retained); recaptured later: `.local/recapture-unit.log`',
  );
  const recorded = fixture({
    'docs/security/slice-evidence.md': evidence,
    [manifestPath]: `LOST  .local/issue-9-unit.log  .local/recapture-unit.log\n${digest('r')}  .local/recapture-unit.log\n`,
  });
  const unrecorded = fixture({
    'docs/security/slice-evidence.md': evidence,
    [manifestPath]: `LOST  .local/issue-9-unit.log  .local/elsewhere.log\n${digest('r')}  .local/recapture-unit.log\n`,
  });
  try {
    assert.equal(run(recorded).status, 0, run(recorded).output);
    const result = run(unrecorded);
    assert.equal(result.status, 1);
    assert.match(result.output, /\.local\/elsewhere\.log/);
  } finally {
    rmSync(recorded, { recursive: true, force: true });
    rmSync(unrecorded, { recursive: true, force: true });
  }
});

test('--record adds present unrecorded artifacts and leaves missing ones failing', () => {
  const root = fixture({
    'docs/security/slice-evidence.md': row(
      '`.local/issue-9-unit.log`, `.local/issue-9-build.log`',
    ),
    '.local/issue-9-unit.log': 'unit',
  });
  try {
    const result = run(root, '--record');
    assert.equal(result.status, 1);
    assert.match(result.output, /issue-9-build\.log/);
    assert.equal(
      readFileSync(join(root, manifestPath), 'utf8'),
      `${digest('unit')}  .local/issue-9-unit.log\n`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a glob citation resolves against the paths the same document records', () => {
  const root = fixture({
    'docs/security/slice-evidence.md': `ignored \`.local/issue-9-*\` logs\n${row('`.local/issue-9-unit.log`')}\nunder \`.local/issue-8-*\`\n`,
    '.local/issue-9-unit.log': 'unit',
    '.local/issue-8-build.log': 'build',
  });
  try {
    const recorded = run(root, '--record');
    assert.equal(recorded.status, 0, recorded.output);
    assert.match(
      readFileSync(join(root, manifestPath), 'utf8'),
      /\.local\/issue-8-build\.log/,
    );
    assert.equal(run(root).status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('--record resolves a lost artifact whose recapture a later document cites', () => {
  const root = fixture({
    'docs/security/a-evidence.md': row('`.local/issue-9-unit.log`'),
    'docs/security/b-evidence.md': row('`.local/recapture-unit.log`'),
    '.local/recapture-unit.log': 'r',
    [manifestPath]:
      'LOST  .local/issue-9-unit.log  .local/recapture-unit.log\n',
  });
  try {
    const result = run(root, '--record');
    assert.equal(result.status, 0, result.output);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('--strict also fails on a recorded artifact that is absent from this checkout', () => {
  const root = fixture({
    'docs/security/slice-evidence.md': row('`.local/issue-9-unit.log`'),
    [manifestPath]: `${digest('unit')}  .local/issue-9-unit.log\n`,
  });
  try {
    assert.equal(run(root).status, 0);
    const strict = run(root, '--strict');
    assert.equal(strict.status, 1);
    assert.match(strict.output, /recorded but absent/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
