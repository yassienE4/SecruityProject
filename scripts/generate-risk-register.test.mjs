import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  mkdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import test from 'node:test';

const generator = resolve('scripts/generate-risk-register.mjs');
const inspectXlsx = String.raw`
import json, sys, zipfile, xml.etree.ElementTree as E
ns = {'s': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}
with zipfile.ZipFile(sys.argv[1]) as z:
    shared = []
    if 'xl/sharedStrings.xml' in z.namelist():
        shared = [''.join(n.itertext()) for n in E.fromstring(z.read('xl/sharedStrings.xml'))]
    sheets = E.fromstring(z.read('xl/workbook.xml')).find('s:sheets', ns)
    result = {}
    for i, sheet in enumerate(sheets, 1):
        cells = {}
        for c in E.fromstring(z.read(f'xl/worksheets/sheet{i}.xml')).findall('.//s:c', ns):
            v = c.find('s:v', ns)
            value = v.text if v is not None else ''
            if c.get('t') == 's': value = shared[int(value)]
            if c.get('t') == 'inlineStr': value = ''.join(c.find('s:is', ns).itertext())
            f = c.find('s:f', ns)
            cells[c.get('r')] = {'value': value, 'formula': f.text if f is not None else None}
        result[sheet.get('name')] = cells
    print(json.dumps(result))
`;

test('generates the four required workbook sheets with scored register rows', () => {
  const output = mkdtempSync(join(tmpdir(), 'aegis-workbook-'));
  const emptyHome = mkdtempSync(join(tmpdir(), 'aegis-fresh-home-'));
  try {
    const generated = spawnSync(
      process.execPath,
      [generator, '--output-dir', output],
      {
        encoding: 'utf8',
        timeout: 60000,
        env: {
          ...process.env,
          RISK_ARTIFACT_MODULES: join(emptyHome, 'missing-runtime'),
        },
      },
    );
    assert.equal(generated.status, 0, generated.stdout + generated.stderr);
    const inspected = spawnSync(
      'python3',
      [
        '-c',
        inspectXlsx,
        join(output, 'risk-register-and-treatment-plan.xlsx'),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(inspected.status, 0, inspected.stderr);
    const sheets = JSON.parse(inspected.stdout);
    assert.deepEqual(Object.keys(sheets), [
      'Matrix and heat map',
      'Risk register',
      'Treatment plan',
      'Method and key',
    ]);
    assert.equal(sheets['Risk register'].A6.value, 'R01');
    assert.equal(sheets['Risk register'].I6.value, '20');
    assert.equal(sheets['Risk register'].I6.formula, 'G6*H6');
    assert.equal(sheets['Risk register'].J6.value, 'Critical');
    assert.equal(sheets['Risk register'].U6.value, '10');
    assert.equal(sheets['Risk register'].W6.value, 'not yet verified');
    assert.equal(sheets['Risk register'].A31.value, 'R26');
    assert.equal(sheets['Treatment plan'].A6.value, 'R01');
    assert.equal(sheets['Treatment plan'].D6.value, 'mitigate');
    assert.match(
      sheets['Treatment plan'].J6.value,
      /Fresh adversarial sign-in/,
    );
    assert.equal(sheets['Treatment plan'].A31.value, 'R26');
    assert.equal(sheets['Matrix and heat map'].B6.value, '4');
    assert.equal(sheets['Matrix and heat map'].B7.value, '21');
    assert.equal(sheets['Matrix and heat map'].B8.value, '1');
    assert.equal(sheets['Matrix and heat map'].B9.value, '0');
    assert.equal(sheets['Matrix and heat map'].B10.value, '26');
    assert.equal(sheets['Matrix and heat map'].F15.value, '20');
    assert.match(sheets['Method and key'].B7.value, /ordinal/);
    assert.match(
      readFileSync(join(output, 'risk-summary.md'), 'utf8'),
      /\| Critical \| 4 \| 0 \|/,
    );
    assert.deepEqual(
      [...readFileSync(join(output, 'risk-heat-map.png')).subarray(0, 8)],
      [137, 80, 78, 71, 13, 10, 26, 10],
    );
  } finally {
    rmSync(output, { recursive: true, force: true });
    rmSync(emptyHome, { recursive: true, force: true });
  }
});

test('regenerates ratings and heat-map counts from changed source and refuses invalid source', () => {
  const root = mkdtempSync(join(tmpdir(), 'aegis-risk-source-'));
  const data = JSON.parse(
    readFileSync('docs/coursework/risk-register.json', 'utf8'),
  );
  const source = join(root, 'docs/coursework/risk-register.json');
  try {
    for (const path of new Set(data.risks.flatMap((r) => r.evidence))) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), 'Synthetic reference-resolution fixture');
    }
    mkdirSync(dirname(source), { recursive: true });
    Object.assign(data.risks[0], { likelihood: 3, score: 15, band: 'High' });
    writeFileSync(source, JSON.stringify(data));
    const generated = spawnSync(
      process.execPath,
      [generator, '--root', root, '--output-dir', join(root, 'output')],
      { encoding: 'utf8', timeout: 60000 },
    );
    assert.equal(generated.status, 0, generated.stdout + generated.stderr);
    const inspected = spawnSync(
      'python3',
      [
        '-c',
        inspectXlsx,
        join(root, 'output/risk-register-and-treatment-plan.xlsx'),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(inspected.status, 0, inspected.stderr);
    const sheets = JSON.parse(inspected.stdout);
    assert.equal(sheets['Risk register'].I6.value, '15');
    assert.equal(sheets['Matrix and heat map'].B6.value, '3');
    assert.equal(sheets['Matrix and heat map'].B7.value, '22');
    assert.equal(sheets['Matrix and heat map'].L15.value, '2');
    data.risks[0].score = 16;
    writeFileSync(source, JSON.stringify(data));
    const rejected = spawnSync(
      process.execPath,
      [generator, '--root', root, '--output-dir', join(root, 'invalid')],
      { encoding: 'utf8', timeout: 60000 },
    );
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stdout + rejected.stderr, /R01.*score/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
