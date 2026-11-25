import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const checker = resolve('scripts/check-mitigation-plan.mjs');
function run(plan, change = () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'aegis-mitigation-'));
  try {
    mkdirSync(join(root, 'docs/coursework'), { recursive: true });
    writeFileSync(
      join(root, 'docs/coursework/risk-register.json'),
      JSON.stringify({
        risks: [
          { id: 'R01', band: 'Critical' },
          { id: 'R02', band: 'High' },
          { id: 'R03', band: 'Medium' },
          { id: 'R04', band: 'Low' },
        ],
      }),
    );
    writeFileSync(join(root, 'docs/coursework/mitigation-plan.md'), plan);
    for (const file of [
      'data-center-recommendations.md',
      'cloud-integration.md',
      'business-continuity.md',
      'mitigation-sources.md',
    ]) {
      writeFileSync(
        join(root, 'docs/coursework', file),
        'Synthetic recommendation fixture.',
      );
    }
    change(root);
    const result = spawnSync(process.execPath, [checker, '--root', root], {
      encoding: 'utf8',
    });
    return { status: result.status, output: result.stdout + result.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('requires an entry for each Critical, High and Medium register ID', () => {
  const result = run('R01, R02 and R03 appear in prose but have no entries.');
  assert.equal(result.status, 1, result.output);
  for (const id of ['R01', 'R02', 'R03'])
    assert.match(
      result.output,
      new RegExp(`${id}: missing mitigation-plan entry`),
    );
});

const complete =
  '| R01 | Synthetic control |\n| R02 | Synthetic control |\n| R03 | Synthetic control |';

test('accepts complete coverage without requiring a Low risk entry', () => {
  const result = run(complete);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /mitigation plan check passed/);
});

test('checks local Markdown links and repository code paths in every recommendation file', () => {
  const result = run(complete, (root) => {
    writeFileSync(
      join(root, 'docs/coursework/cloud-integration.md'),
      '[Missing design](missing.md#design) and `infra/missing.conf`.',
    );
  });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /cloud-integration.md.*missing.md/);
  assert.match(result.output, /cloud-integration.md.*infra\/missing.conf/);
});

test('rejects duplicate or unknown entry IDs instead of hiding coverage mistakes', () => {
  const result = run(`${complete}\n| R01 | Duplicate |\n| R99 | Unknown |`);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /R01: duplicate mitigation-plan entry/);
  assert.match(result.output, /R99: unknown register ID/);
});

test('accepts existing files and web citations, and rejects missing documents or directory/escape links', () => {
  const valid = run(
    `${complete}\n[Reference](cloud-integration.md#identity) [Web](https://example.invalid/source) \`docs/coursework/risk-register.json\``,
  );
  assert.equal(valid.status, 0, valid.output);
  for (const target of ['../', '../../../../outside.md']) {
    const result = run(`${complete}\n[Bad](${target})`);
    assert.equal(result.status, 1, result.output);
    assert.match(
      result.output,
      /referenced file missing or outside repository/,
    );
  }
  const missing = run(complete, (root) =>
    rmSync(join(root, 'docs/coursework/business-continuity.md')),
  );
  assert.equal(missing.status, 1, missing.output);
  assert.match(
    missing.output,
    /business-continuity.md: recommendation file missing/,
  );
});

test('accepts mitigation table padding produced by Markdown formatters', () => {
  const result = run(
    '| R01         | Control |\n| R02         | Control |\n| R03         | Control |',
  );
  assert.equal(result.status, 0, result.output);
});
