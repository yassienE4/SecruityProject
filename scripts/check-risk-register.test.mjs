import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

const source = JSON.parse(
  readFileSync('docs/coursework/risk-register.json', 'utf8'),
);
const checker = resolve('scripts/check-risk-register.mjs');

function run(change = () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'aegis-risk-'));
  const data = structuredClone(source);
  try {
    // Synthetic files test reference resolution, not the truth of the evidence.
    for (const path of new Set(data.risks.flatMap((r) => r.evidence))) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(
        join(root, path),
        'Synthetic reference-resolution fixture\n',
      );
    }
    change(data, root);
    mkdirSync(join(root, 'docs/coursework'), { recursive: true });
    writeFileSync(
      join(root, 'docs/coursework/risk-register.json'),
      JSON.stringify(data),
    );
    const result = spawnSync(process.execPath, [checker, '--root', root], {
      encoding: 'utf8',
    });
    return { status: result.status, output: result.stdout + result.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('accepts the complete register with provisional residuals and resolvable references', () => {
  const result = run();
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /26 risks/);
});

test('rejects incorrect scores, bands and non-integer ordinal inputs at either rating', () => {
  for (const [field, value, rating] of [
    ['score', 19, 'inherent'],
    ['band', 'High', 'inherent'],
    ['likelihood', 0, 'inherent'],
    ['impact', 2.5, 'inherent'],
    ['score', 9, 'residual'],
    ['band', 'Medium', 'residual'],
    ['likelihood', 6, 'residual'],
    ['impact', null, 'residual'],
  ]) {
    const result = run((data) => {
      (rating === 'residual' ? data.risks[0].residual : data.risks[0])[field] =
        value;
    });
    assert.notEqual(result.status, 0, `${rating} ${field}: ${result.output}`);
    assert.match(result.output, /R01.*(score|band|ordinal)/);
  }
});

test('requires a complete treatment for Critical, High and Medium risks', () => {
  for (const index of [0, 2, 24]) {
    for (const field of [
      null,
      'plannedControls',
      'option',
      'priority',
      'costBand',
      'targetDate',
      'verification',
    ]) {
      const result = run((data) => {
        if (field) data.risks[index].treatment[field] = '';
        else delete data.risks[index].treatment;
      });
      assert.notEqual(result.status, 0, result.output);
      assert.match(result.output, /R\d+.*treatment/);
    }
  }
});

test('keeps treatment fields present when a reassessment moves a row to Low', () => {
  const result = run((data) => {
    Object.assign(data.risks[0], {
      likelihood: 1,
      impact: 4,
      score: 4,
      band: 'Low',
    });
    delete data.risks[0].treatment;
  });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /R01.*treatment/);
});

test('rejects missing evidence even when residual reduction is not yet verified', () => {
  const result = run((data, root) =>
    rmSync(join(root, data.risks[0].evidence[0])),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /R01.*evidence.*mfa-evidence/);
});

test('requires residual reduction to cite a control and existing evidence or say not yet verified', () => {
  for (const status of ['', 'verified', 'not verified']) {
    const result = run((data) => {
      data.risks[0].residual.status = status;
    });
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, /R01.*residual.*(evidence|status)/);
  }
});

test('requires an allowed named fictional Simpsons risk owner and retains original IDs', () => {
  for (const change of [
    (d) => {
      d.risks[0].riskOwner = 'IT lead, TBD';
    },
    (d) => {
      d.owners.push('Real person');
      d.risks[0].riskOwner = 'Real person';
    },
    (d) => {
      d.risks.splice(0, 1);
    },
    (d) => {
      d.risks[1].id = 'R01';
    },
  ]) {
    const result = run(change);
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, /owner|R01|duplicate/);
  }
});

test('validates cited residual files and requires control attribution for a verified reduction', () => {
  const backed = (data) => {
    data.risks[0].residual.status = 'verified';
    data.risks[0].residual.evidence = [data.risks[0].evidence[0]];
  };
  const valid = run(backed);
  assert.equal(valid.status, 0, valid.output);
  for (const change of [
    (data) => {
      backed(data);
      data.risks[0].residual.control = '';
    },
    (data) => {
      backed(data);
      data.risks[0].residual.evidence = ['missing.log'];
    },
    (data) => {
      data.risks[0].residual.evidence = ['missing.log'];
    },
    (data) => {
      data.risks[0].evidence = ['../outside.md'];
    },
    (data) => {
      data.risks[0].evidence = ['docs'];
    },
  ]) {
    const result = run(change);
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, /R01.*(evidence|control)/);
  }
});

test('enforces the published band boundaries and complete row fields', () => {
  for (const [likelihood, impact, score, band] of [
    [1, 4, 4, 'Low'],
    [1, 5, 5, 'Medium'],
    [3, 3, 9, 'Medium'],
    [2, 5, 10, 'High'],
    [4, 4, 16, 'High'],
    [4, 5, 20, 'Critical'],
    [5, 5, 25, 'Critical'],
  ]) {
    const result = run((data) =>
      Object.assign(data.risks[0], { likelihood, impact, score, band }),
    );
    assert.equal(result.status, 0, result.output);
  }
  for (const field of [
    'assets',
    'threat',
    'vulnerability',
    'existingControls',
    'ratingRationale',
    'title',
    'baseline',
  ]) {
    const result = run((data) => {
      delete data.risks[0][field];
    });
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, new RegExp(`R01.*${field}`));
  }
  const changedKey = run((data) => {
    data.method.bands.High = [11, 16];
  });
  assert.notEqual(changedKey.status, 0);
  assert.match(changedKey.output, /band.*key/);
});
