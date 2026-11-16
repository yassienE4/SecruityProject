import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

const checker = resolve('scripts/check-critical-evaluation.mjs');

const validFiles = {
  'docs/coursework/critical-evaluation.md':
    '# Critical evaluation\n\nOverview. See R01 [E01].\n',
  'docs/coursework/evaluation-authentication.md':
    '# Authentication\n\nPasswords and TOTP address R01 [E01]. Code in `apps/api/src/passwords.ts`.\n',
  'docs/coursework/evaluation-encryption.md':
    '# Encryption\n\nAES-GCM protects seeds against R10 [E02].\n',
  'docs/coursework/evaluation-assessment.md':
    '# Assessment\n\n| Tool | Result |\n| --- | --- |\n| ZAP | PENDING #31 |\n',
  'docs/coursework/evaluation-sources.md':
    '# Sources\n\n## E01\n\nOWASP Foundation. (n.d.). Password storage.\n\n## E02\n\nNIST. (2007). SP 800-38D.\n',
  'docs/coursework/risk-register.json': JSON.stringify({
    risks: [{ id: 'R01' }, { id: 'R10' }],
  }),
  'apps/api/src/passwords.ts': 'export const x = 1;\n',
};

function run(change = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aegis-evaluation-'));
  try {
    const files = { ...validFiles, ...change };
    for (const [path, content] of Object.entries(files)) {
      if (content === null) continue;
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const result = spawnSync(process.execPath, [checker, '--root', root], {
      encoding: 'utf8',
    });
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const edit = (path, transform) => ({ [path]: transform(validFiles[path]) });

test('accepts an evaluation whose files, sources, risks and placeholder hold together', () => {
  const result = run();
  assert.equal(result.status, 0, result.output);
});

test('rejects a repository missing one of the evaluation documents', () => {
  const result = run({ 'docs/coursework/evaluation-encryption.md': null });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /evaluation-encryption\.md/);
});

test('rejects a cited repository file that does not exist', () => {
  const result = run(
    edit('docs/coursework/evaluation-authentication.md', (text) =>
      text.replace('apps/api/src/passwords.ts', 'apps/api/src/invented.ts'),
    ),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /invented\.ts/);
});

test('rejects a source key that the sources record does not define', () => {
  const result = run(
    edit('docs/coursework/evaluation-encryption.md', (text) =>
      text.replace('[E02]', '[E09]'),
    ),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /E09/);
});

test('rejects a risk ID that the risk register does not contain', () => {
  const result = run(
    edit('docs/coursework/evaluation-authentication.md', (text) =>
      text.replace('R01', 'R77'),
    ),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /R77/);
});

test('rejects an assessment document whose #31 results placeholder was removed', () => {
  const result = run(
    edit('docs/coursework/evaluation-assessment.md', (text) =>
      text.replace('PENDING #31', 'no findings'),
    ),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /#31/);
});

test('rejects a synonym the coursework glossary tells authors to avoid', () => {
  const result = run(
    edit('docs/coursework/evaluation-encryption.md', (text) =>
      text.concat('\nThe DR site holds the encrypted copy.\n'),
    ),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /DR site/);
});
