import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

const checker = resolve('scripts/check-scenario-baseline.mjs');

const validBaseline = `# Scenario baseline

## Assumptions

| ID | Assumption | Status |
| --- | --- | --- |
| A01 | About 12,000 students | Assumption |
| A02 | About 1,000 staff | Assumption |

## Asset inventory

| ID | Asset | Classification | Reason |
| --- | --- | --- | --- |
| AS01 | Aegis LMS | Critical workload | Holds grades |
| AS02 | Uptime monitor | Non-critical workload | No personal data |

## Data flows

\`\`\`mermaid
flowchart TB
  subgraph onprem["Trust boundary: on-prem data center"]
    A --> B
  end
\`\`\`

## Compliance mapping

| ID | Obligation | Control | Status |
| --- | --- | --- | --- |
| GD01 | Art. 32 security [C01] | \`docs/security/real-evidence.md\` | Implemented locally |
| GD02 | Art. 33 notification [C01] | Incident process | Not implemented |
| FE01 | 34 CFR 99.10 [C02] | Backups on the recovery site | Planned data-center design |

## Limits

No certification is claimed. State-specific privacy laws are not assigned to a jurisdiction.
`;

const validSources = `# Sources

## C01

European Parliament and Council. (2016). Regulation (EU) 2016/679.

## C02

U.S. Department of Education. 34 C.F.R. Part 99.
`;

function run(change = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aegis-scenario-'));
  try {
    const files = {
      'docs/coursework/scenario-baseline.md': validBaseline,
      'docs/coursework/scenario-sources.md': validSources,
      'docs/security/real-evidence.md': '# Evidence\n',
      ...change.files,
    };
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

const baseline = (transform) => ({
  files: { 'docs/coursework/scenario-baseline.md': transform(validBaseline) },
});

test('accepts a baseline whose assumptions, assets, evidence and sources hold together', () => {
  const result = run();
  assert.equal(result.status, 0, result.output);
});

test('rejects a repository without the baseline document', () => {
  const result = run({
    files: { 'docs/coursework/scenario-baseline.md': null },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /scenario-baseline\.md/);
});

test('rejects an assumption that is not labelled as an assumption', () => {
  const result = run(
    baseline((text) =>
      text.replace(
        '| A02 | About 1,000 staff | Assumption |',
        '| A02 | About 1,000 staff | Fact |',
      ),
    ),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /A02/);
});

test('rejects an asset with no workload classification', () => {
  const result = run(
    baseline((text) => text.replace('| Non-critical workload |', '| Low |')),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /AS02/);
});

test('rejects a cited repository file that does not exist', () => {
  const result = run(
    baseline((text) =>
      text.replace(
        'docs/security/real-evidence.md',
        'docs/security/invented-evidence.md',
      ),
    ),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /invented-evidence\.md/);
});

test('rejects a control claimed as implemented that cites no repository file', () => {
  const result = run(
    baseline((text) =>
      text.replace(
        '| GD02 | Art. 33 notification [C01] | Incident process | Not implemented |',
        '| GD02 | Art. 33 notification [C01] | Incident process | Implemented locally |',
      ),
    ),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /GD02/);
});

test('rejects a compliance row with an unknown status', () => {
  const result = run(
    baseline((text) =>
      text.replace('| Planned data-center design |', '| Done |'),
    ),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /FE01/);
});

test('rejects a source key that the sources record does not define', () => {
  const result = run(baseline((text) => text.replace('[C02]', '[C09]')));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /C09/);
});

test('rejects a baseline with no data-flow diagram showing a trust boundary', () => {
  const result = run(
    baseline((text) =>
      text.replace(/subgraph[^\n]*\n/, '').replace('  end\n', ''),
    ),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /trust boundar/i);
});

test('rejects a synonym the coursework glossary tells authors to avoid', () => {
  const result = run(
    baseline((text) => `${text}\nThe DR site takes over after a disaster.\n`),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /DR site/);
});

test('rejects a baseline that does not state the limit of the compliance claim', () => {
  const result = run(
    baseline((text) => text.replace(/No certification is claimed\./, '')),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /certification/i);
});
