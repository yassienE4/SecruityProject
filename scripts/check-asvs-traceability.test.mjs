import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

const checker = resolve('scripts/check-asvs-traceability.mjs');
const selection = `id,level,section,decision,control,evidence,rationale,status
"v5.0.0-1.1.1","2","V1.1","selected","S01","E13","Decode once before validating.","planned"
"v5.0.0-1.1.2","2","V1.1","selected","S01","E13","Encode at the final sink.","planned"
"v5.0.0-1.1.3","2","V1.1","not-selected","","","Not selected for this scope.","not-selected"
`;
const header = 'id,control,assessment,evidence,note\n';
const files = {
  'apps/api/test/unit/a.spec.ts': '',
  'docs/security/policy.md': '',
  'docs/security/asvs-5.0.0.csv': selection,
};

function run(trace, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'check-asvs-'));
  try {
    for (const [path, content] of Object.entries({
      ...files,
      ...extra,
      'docs/security/asvs-traceability.csv': header + trace,
    })) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const result = spawnSync(process.execPath, [checker, '--root', root], {
      encoding: 'utf8',
    });
    return { status: result.status, output: result.stdout + result.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const valid =
  'v5.0.0-1.1.1,S01,test-evidenced,apps/api/test/unit/a.spec.ts,Covered.\n' +
  'v5.0.0-1.1.2,S01,unverified,,Not assessed.\n';

test('accepts one honest row per selected requirement and reports the counts', () => {
  const result = run(valid);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /2 selected requirements/);
  assert.match(result.output, /test-evidenced 1/);
});

test('fails on a selected requirement with no row, and on a row that is not selected', () => {
  const missing = run(valid.split('\n')[0] + '\n');
  assert.equal(missing.status, 1);
  assert.match(missing.output, /v5\.0\.0-1\.1\.2: no traceability row/);
  const extra = run(valid + 'v5.0.0-1.1.3,S01,unverified,,Not assessed.\n');
  assert.equal(extra.status, 1);
  assert.match(extra.output, /v5\.0\.0-1\.1\.3: not a selected requirement/);
});

test('refuses a status outside the vocabulary, such as "verified" or "passed"', () => {
  const result = run(valid.replace('unverified', 'verified'));
  assert.equal(result.status, 1);
  assert.match(result.output, /invalid assessment "verified"/);
});

test('fails on cited evidence that does not exist', () => {
  const result = run(valid.replace('a.spec.ts', 'gone.spec.ts'));
  assert.equal(result.status, 1);
  assert.match(result.output, /gone\.spec\.ts does not exist/);
});

test('requires a test or evidence record for test-evidenced and a document for documented', () => {
  const docOnly = run(
    valid.replace('apps/api/test/unit/a.spec.ts', 'docs/security/policy.md'),
  );
  assert.equal(docOnly.status, 1);
  assert.match(docOnly.output, /cites no test or evidence record/);
  const documented = run(valid.replace('unverified,,', 'documented,,'));
  assert.equal(documented.status, 1);
  assert.match(documented.output, /documented row cites no document/);
});

test('requires a note on every row that is not evidenced, and a matching control', () => {
  const silent = run(valid.replace('Not assessed.', ''));
  assert.equal(silent.status, 1);
  assert.match(silent.output, /needs a note/);
  const control = run(valid.replace('1.1.1,S01', '1.1.1,S02'));
  assert.equal(control.status, 1);
  assert.match(control.output, /control S02 differs from the selection S01/);
});
