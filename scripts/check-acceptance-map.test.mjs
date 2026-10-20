import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const checker = resolve('scripts/check-acceptance-map.mjs');
const acceptance = 'docs/security/acceptance-map.md';
const asvs = 'docs/security/asvs-5.0.0.csv';

function runFixture(change) {
  const root = mkdtempSync(join(tmpdir(), 'aegis-acceptance-'));
  try {
    cpSync(resolve('docs'), join(root, 'docs'), { recursive: true });
    if (change) {
      const path = join(root, change.path);
      const original = readFileSync(path, 'utf8');
      const changed = change.transform(original);
      assert.notEqual(
        changed,
        original,
        'test mutation must change the fixture',
      );
      writeFileSync(path, changed);
    }
    return spawnSync(process.execPath, [checker, '--root', root], {
      encoding: 'utf8',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('CLI accepts complete planned mappings without reporting workflow success', () => {
  const result = runFixture();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /76 stories/);
  assert.match(result.stdout, /345 exact ASVS IDs/);
  assert.match(
    result.stdout,
    /Structure only; workflow evidence remains planned/,
  );
});

for (const scenario of [
  {
    name: 'missing story',
    path: acceptance,
    transform: (text) => text.replace(/^\| US24 .*\n/m, ''),
    error: /story coverage/,
  },
  {
    name: 'duplicated story',
    path: acceptance,
    transform: (text) => text.replace('| US24 |', '| US23 |'),
    error: /story coverage: duplicate ID/,
  },
  {
    name: 'unknown evidence',
    path: acceptance,
    transform: (text) => text.replace('| E01 |', '| E99 |'),
    error: /unknown evidence reference E99/,
  },
  {
    name: 'missing story ticket',
    path: acceptance,
    transform: (text) => text.replace('| US01 | #5 |', '| US01 | — |'),
    error: /US01: missing mapping/,
  },
  {
    name: 'missing proposal section',
    path: acceptance,
    transform: (text) => text.replace(/^\| C14 .*\n/m, ''),
    error: /proposal sections/,
  },
  {
    name: 'missing backlog item',
    path: acceptance,
    transform: (text) => text.replace(/^\| B26 .*\n/m, ''),
    error: /backlog crosswalk/,
  },
  {
    name: 'unknown permission',
    path: acceptance,
    transform: (text) => text.replace('P05/P06', 'P99/P06'),
    error: /unknown permission reference P99/,
  },
  {
    name: 'backlog ID retained without mapping cells',
    path: acceptance,
    transform: (text) => text.replace(/^\| B26 .*$/m, '| B26 |'),
    error: /B26: incorrect crosswalk column count/,
  },
  {
    name: 'backlog ID retained with empty ticket',
    path: acceptance,
    transform: (text) => text.replace('| B26 | #32 |', '| B26 | |'),
    error: /B26: missing crosswalk ticket/,
  },
  {
    name: 'missing common deny predicate',
    path: 'docs/security/permission-map.md',
    transform: (text) =>
      text.replace(
        'P00 applies to every rule',
        'Default deny applies to every rule',
      ),
    error: /permission rules/,
  },
  {
    name: 'duplicate workflow case',
    path: 'docs/security/permission-map.md',
    transform: (text) => text.replace('| W08 |', '| W07 |'),
    error: /workflow cases: duplicate ID/,
  },
  {
    name: 'invented ASVS ID',
    path: asvs,
    transform: (text) => text.replace('v5.0.0-1.1.1', 'v5.0.0-99.1.1'),
    error: /ASVS ID\/level\/section inventory differs/,
  },
  {
    name: 'missing ASVS decision',
    path: asvs,
    transform: (text) => text.replace(/selected/, 'undecided'),
    error: /invalid decision/,
  },
  {
    name: 'invented ASVS section',
    path: asvs,
    transform: (text) =>
      text.replace(
        'V1.1 Encoding and Sanitization Architecture',
        'V99.1 Invented section',
      ),
    error: /ASVS ID\/level\/section inventory differs/,
  },
  {
    name: 'undefined ASVS control',
    path: asvs,
    transform: (text) => text.replace('"S01"', '"S99"'),
    error: /unknown control S99/,
  },
  {
    name: 'empty permission scope',
    path: 'docs/security/permission-map.md',
    transform: (text) => text.replace('| Self |', '| |'),
    error: /P07: incomplete action\/scope\/relationship\/denial/,
  },
  {
    name: 'selected ASVS relabeled passed',
    path: asvs,
    transform: (text) => text.replace(/planned/, 'passed'),
    error: /selection is not passed evidence/,
  },
  {
    name: 'truncated ASVS inventory',
    path: asvs,
    transform: (text) =>
      text.trimEnd().split('\n').slice(0, -1).join('\n') + '\n',
    error: /expected all 345/,
  },
]) {
  test(`CLI rejects ${scenario.name}`, () => {
    const result = runFixture(scenario);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, scenario.error);
  });
}
