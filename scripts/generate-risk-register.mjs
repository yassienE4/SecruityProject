// Build-time only dependency: @oai/artifact-tool 2.8.134, supplied by the
// Codex artifact runtime. It is not installed into the application workspace.
import { readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const { values } = parseArgs({
  options: {
    root: { type: 'string', default: '.' },
    'output-dir': { type: 'string' },
    'preview-dir': { type: 'string' },
  },
});
const root = resolve(values.root);
const checked = spawnSync(
  process.execPath,
  [
    fileURLToPath(new URL('./check-risk-register.mjs', import.meta.url)),
    '--root',
    root,
  ],
  { encoding: 'utf8' },
);
if (checked.status !== 0) {
  console.error(checked.stdout + checked.stderr);
  process.exit(1);
}
const data = JSON.parse(
  readFileSync(join(root, 'docs/coursework/risk-register.json'), 'utf8'),
);
const modules =
  process.env.RISK_ARTIFACT_MODULES ??
  join(
    homedir(),
    '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules',
  );
const metadata = JSON.parse(
  readFileSync(join(modules, '@oai/artifact-tool/package.json'), 'utf8'),
);
if (metadata.version !== '2.8.134')
  throw new Error('Risk workbook requires @oai/artifact-tool 2.8.134');
const require = createRequire(join(modules, '..', 'risk-generator.cjs'));
const { Workbook, SpreadsheetFile } = await import(
  pathToFileURL(require.resolve('@oai/artifact-tool')).href
);
const workbook = Workbook.create();
const matrix = workbook.worksheets.add('Matrix and heat map');
const register = workbook.worksheets.add('Risk register');
const treatment = workbook.worksheets.add('Treatment plan');
const method = workbook.worksheets.add('Method and key');
const last = data.risks.length + 5;
register.getRange('A5:AA5').values = [
  [
    'ID',
    'Risk',
    'Asset',
    'Threat',
    'Vulnerability',
    'Existing controls',
    'Likelihood',
    'Impact',
    'Score',
    'Severity band',
    'CIA/person impact rationale',
    'Treatment option',
    'Planned controls',
    'Risk owner',
    'Priority',
    'Relative cost',
    'Target date (proposed)',
    'Evidence references',
    'Residual likelihood',
    'Residual impact',
    'Residual score',
    'Residual band',
    'Residual status',
    'Residual control',
    'Residual evidence',
    'Acceptance',
    'Baseline mapping',
  ],
];
for (const [i, risk] of data.risks.entries()) {
  const row = i + 6;
  const t = risk.treatment;
  const r = risk.residual;
  register.getRange(`A${row}:AA${row}`).values = [
    [
      risk.id,
      risk.title,
      risk.assets,
      risk.threat,
      risk.vulnerability,
      risk.existingControls,
      risk.likelihood,
      risk.impact,
      null,
      null,
      risk.ratingRationale,
      t?.option ?? '',
      t?.plannedControls ?? '',
      risk.riskOwner,
      t?.priority ?? '',
      t?.costBand ?? '',
      new Date(t.targetDate),
      risk.evidence.join('\n'),
      r.likelihood,
      r.impact,
      null,
      null,
      r.status,
      r.control,
      r.evidence.join('\n') || 'No verification evidence claimed',
      r.acceptance,
      risk.baseline,
    ],
  ];
  register.getRange(`I${row}:J${row}`).formulas = [
    [
      `=G${row}*H${row}`,
      `=IF(I${row}>=17,"Critical",IF(I${row}>=10,"High",IF(I${row}>=5,"Medium","Low")))`,
    ],
  ];
  register.getRange(`U${row}:V${row}`).formulas = [
    [
      `=S${row}*T${row}`,
      `=IF(U${row}>=17,"Critical",IF(U${row}>=10,"High",IF(U${row}>=5,"Medium","Low")))`,
    ],
  ];
}
treatment.getRange('A5:O5').values = [
  [
    'ID',
    'Risk',
    'Severity band',
    'Treatment option',
    'Planned controls',
    'Risk owner',
    'Priority',
    'Relative cost',
    'Target date (proposed)',
    'Verification / exit criteria',
    'Status',
    'Residual score',
    'Residual band',
    'Residual status',
    'Evidence references',
  ],
];
for (const [i, risk] of data.risks.entries()) {
  const row = i + 6;
  treatment.getRange(`A${row}:O${row}`).formulas = [
    [
      `='Risk register'!A${row}`,
      `='Risk register'!B${row}`,
      `='Risk register'!J${row}`,
      `='Risk register'!L${row}`,
      `='Risk register'!M${row}`,
      `='Risk register'!N${row}`,
      `='Risk register'!O${row}`,
      `='Risk register'!P${row}`,
      `='Risk register'!Q${row}`,
      null,
      null,
      `='Risk register'!U${row}`,
      `='Risk register'!V${row}`,
      `='Risk register'!W${row}`,
      `='Risk register'!R${row}`,
    ],
  ];
  treatment.getRange(`J${row}:K${row}`).values = [
    [
      risk.treatment?.verification ?? '',
      risk.treatment?.status ?? 'No treatment proposed',
    ],
  ];
}
matrix.getRange('A5:C10').values = [
  ['Severity band', 'Inherent count', 'Target residual count'],
  ['Critical', null, null],
  ['High', null, null],
  ['Medium', null, null],
  ['Low', null, null],
  ['Total', null, null],
];
for (let row = 6; row <= 9; row++) {
  matrix.getRange(`B${row}:C${row}`).formulas = [
    [
      `=COUNTIF('Risk register'!J6:J${last},A${row})`,
      `=COUNTIF('Risk register'!V6:V${last},A${row})`,
    ],
  ];
}
matrix.getRange('B10:C10').formulas = [['=SUM(B6:B9)', '=SUM(C6:C9)']];
matrix.getRange('A12').values = [
  ['Local severity matrix: likelihood × impact'],
];
matrix.getRange('H12').values = [['Inherent risk locations']];
matrix.getRange('A13:F18').values = [
  ['L / I', 1, 2, 3, 4, 5],
  ...[5, 4, 3, 2, 1].map((l) => [l, ...[1, 2, 3, 4, 5].map((i) => l * i)]),
];
matrix.getRange('G13:L18').values = [
  ['L / I', 1, 2, 3, 4, 5],
  ...[5, 4, 3, 2, 1].map((l) => [l, null, null, null, null, null]),
];
matrix.getRange('A21').values = [
  ['Target residual locations: all not yet verified'],
];
matrix.getRange('A22:F27').values = [
  ['L / I', 1, 2, 3, 4, 5],
  ...[5, 4, 3, 2, 1].map((l) => [l, null, null, null, null, null]),
];
for (let offset = 0; offset < 5; offset++) {
  const likelihood = 5 - offset;
  matrix.getRange(`H${14 + offset}:L${14 + offset}`).formulas = [
    [1, 2, 3, 4, 5].map(
      (impact) =>
        `=COUNTIFS('Risk register'!G6:G${last},${likelihood},'Risk register'!H6:H${last},${impact})`,
    ),
  ];
  matrix.getRange(`B${23 + offset}:F${23 + offset}`).formulas = [
    [1, 2, 3, 4, 5].map(
      (impact) =>
        `=COUNTIFS('Risk register'!S6:S${last},${likelihood},'Risk register'!T6:T${last},${impact})`,
    ),
  ];
}
matrix.getRange('H22:I26').values = [
  ['Severity band', 'Score range'],
  ['Low', '1–4'],
  ['Medium', '5–9'],
  ['High', '10–16'],
  ['Critical', '17–25'],
];
const methodRows = [
  ['Framework', data.method.framing],
  ['Assessment horizon', data.method.horizon],
  ['Scoring', data.method.scoring],
  ['Scope', data.scope],
  ['As of', new Date(data.asOf)],
  ...data.method.likelihoodAnchors.map((v, i) => [`Likelihood ${i + 1}`, v]),
  ...data.method.impactAnchors.map((v, i) => [`Impact ${i + 1}`, v]),
  ...Object.entries(data.method.bands).map(([k, v]) => [
    `${k} severity band`,
    v.join('–'),
  ]),
  ...Object.entries(data.method.priorityKey),
  ...Object.entries(data.method.costKey).map(([k, v]) => [
    `${k} relative cost`,
    v,
  ]),
  [
    'Cost/date assumptions',
    'Relative effort bands and proposed review dates, not quotes, approved budgets or delivery commitments. N5 develops costs and sequencing.',
  ],
  [
    'Residual status',
    'All residuals are conditional treatment targets, not yet verified. Existing evidence is local self-review; missing artifacts remain disclosed.',
  ],
  ['Acceptance', data.method.acceptance],
  ...data.owners.map((v) => ['Fictional risk owner', v]),
  [
    'Source of truth',
    'docs/coursework/risk-register.json; edit JSON and regenerate, never maintain workbook copies separately.',
  ],
  [
    'Assessment narrative',
    'docs/coursework/risk-assessment.md; method, uncertainty and N5/N6 handoff.',
  ],
  [
    'Proposal traceability',
    'docs/security-verification.md R01–R14; docs/proposal.md section 9; originals retained with scenario re-scoring.',
  ],
  [
    'Scenario and law sources',
    'docs/coursework/scenario-baseline.md; docs/coursework/scenario-sources.md (C01 GDPR, C02 FERPA).',
  ],
  [
    'NIST sources',
    'docs/sources.md S04 https://doi.org/10.6028/NIST.SP.800-39; S05 https://doi.org/10.6028/NIST.SP.800-30r1',
  ],
  [
    'Evidence limits',
    'docs/security/evidence-artifact-gaps.md; references establish traceability, not independent control assurance.',
  ],
];
method.getRange(`A5:B${4 + methodRows.length}`).values = methodRows;
for (const [sheet, title, end] of [
  [matrix, 'Simpsons University risk assessment', 'L27'],
  [register, 'Risk register', `AA${last}`],
  [treatment, 'Treatment plan', `O${last}`],
  [method, 'Method and key', `B${4 + methodRows.length}`],
]) {
  sheet.showGridLines = false;
  sheet.getRange(`A1:${end}`).format.font = {
    name: 'Arial',
    size: 10,
    color: '#17243A',
  };
  sheet.getRange(`A1:${end}`).format.verticalAlignment = 'top';
  sheet.getRange('A2').values = [[title]];
  sheet.getRange('A2').format.font = {
    name: 'Arial',
    size: 14,
    bold: true,
    color: '#17243A',
  };
  sheet.getRange('A3').values = [
    [
      `As of ${data.asOf}. Ordinal planning assumptions. All residual reductions not yet verified.`,
    ],
  ];
  sheet.getRange('A3').format.font = { italic: true, color: '#475569' };
}
const colors = {
  Low: '#DCEBDC',
  Medium: '#F7EDB0',
  High: '#F7CCA1',
  Critical: '#E8A6A8',
};
const severity = (score) =>
  score >= 17
    ? 'Critical'
    : score >= 10
      ? 'High'
      : score >= 5
        ? 'Medium'
        : 'Low';
function header(sheet, range) {
  sheet.getRange(range).format = {
    fill: '#253C5B',
    font: { name: 'Arial', size: 10, bold: true, color: '#FFFFFF' },
    wrapText: true,
    rowHeight: 32,
    verticalAlignment: 'center',
    horizontalAlignment: 'center',
  };
}
for (const [sheet, end, tableName] of [
  [register, 'AA', 'RiskRegister'],
  [treatment, 'O', 'RiskTreatment'],
]) {
  sheet.getRange(`A5:${end}${last}`).format.wrapText = true;
  sheet.getRange(`A5:${end}${last}`).format.columnWidth = 34;
  sheet.getRange(`A5:A${last}`).format.columnWidth = 9;
  sheet.tables.add(`A5:${end}${last}`, true, tableName);
  header(sheet, `A5:${end}5`);
  sheet.freezePanes.freezeRows(5);
  sheet.tabColor = '#253C5B';
}
for (const col of [
  'G',
  'H',
  'I',
  'J',
  'L',
  'O',
  'P',
  'Q',
  'S',
  'T',
  'U',
  'V',
  'W',
])
  register.getRange(`${col}5:${col}${last}`).format.columnWidth = [
    'G',
    'H',
    'I',
    'S',
    'T',
    'U',
  ].includes(col)
    ? 12
    : 21;
for (const col of ['F', 'K', 'M', 'R', 'X', 'Y', 'Z'])
  register.getRange(`${col}5:${col}${last}`).format.columnWidth = 55;
register.getRange(`Q6:Q${last}`).setNumberFormat('yyyy-mm-dd');
treatment.getRange(`I6:I${last}`).setNumberFormat('yyyy-mm-dd');
for (const col of ['E', 'J', 'O'])
  treatment.getRange(`${col}5:${col}${last}`).format.columnWidth = 60;
for (const col of ['C', 'D', 'G', 'H', 'I', 'K', 'L', 'M', 'N'])
  treatment.getRange(`${col}5:${col}${last}`).format.columnWidth = 22;
for (const col of ['G', 'H', 'S', 'T'])
  register.dataValidations.add({
    range: `${col}6:${col}${last}`,
    rule: { type: 'whole', operator: 'between', formula1: 1, formula2: 5 },
  });
for (const [name, color] of Object.entries(colors)) {
  for (const [sheet, col] of [
    [register, 'J'],
    [register, 'V'],
    [treatment, 'C'],
    [treatment, 'M'],
  ]) {
    sheet
      .getRange(`${col}6:${col}${last}`)
      .conditionalFormats.add('containsText', {
        text: name,
        format: { fill: color, font: { bold: true, color: '#17243A' } },
      });
  }
}
matrix.getRange('A5:L27').format.columnWidth = 15;
matrix.getRange('A5:A27').format.columnWidth = 24;
matrix.getRange('A5:C10').format.columnWidth = 24;
matrix.getRange('A5:C10').format.rowHeight = 26;
header(matrix, 'A5:C5');
for (const range of ['A13:F13', 'G13:L13', 'A22:F22', 'H22:I22'])
  header(matrix, range);
for (let offset = 0; offset < 5; offset++) {
  for (let impact = 1; impact <= 5; impact++) {
    const fill = colors[severity((5 - offset) * impact)];
    for (const [col, row] of [
      [impact, 14 + offset],
      [impact + 6, 14 + offset],
      [impact, 23 + offset],
    ]) {
      const cell = matrix.getRangeByIndexes(row - 1, col, 1, 1);
      cell.format = {
        fill,
        font: { name: 'Arial', size: 12, bold: true, color: '#17243A' },
        horizontalAlignment: 'center',
        verticalAlignment: 'center',
        rowHeight: 38,
      };
    }
  }
}
matrix.getRange('H12').values = [['Inherent counts (risks)']];
matrix.getRange('A21').values = [
  ['Target residual counts (risks): not yet verified'],
];
for (let n = 0; n < 4; n++)
  matrix.getRange(`H${23 + n}:I${23 + n}`).format.fill =
    colors[['Low', 'Medium', 'High', 'Critical'][n]];
method.getRange(`A5:A${4 + methodRows.length}`).format.columnWidth = 30;
method.getRange(`B5:B${4 + methodRows.length}`).format.columnWidth = 115;
method.getRange(`A5:B${4 + methodRows.length}`).format.wrapText = true;
method.getRange(`A5:B${4 + methodRows.length}`).format.rowHeight = 54;
method.getRange('B9').setNumberFormat('yyyy-mm-dd');
method.tabColor = '#64748B';
register.getRange(`A6:AA${last}`).format.autofitRows();
treatment.getRange(`A6:O${last}`).format.autofitRows();
workbook.recalculate();
const output = resolve(
  values['output-dir'] ?? join(root, 'docs/coursework/generated'),
);
mkdirSync(output, { recursive: true });
const heatMap = await workbook.render({
  sheetName: matrix.name,
  range: 'A1:L28',
  scale: 1.5,
  format: 'png',
  headers: false,
});
writeFileSync(
  join(output, 'risk-heat-map.png'),
  new Uint8Array(await heatMap.arrayBuffer()),
);
const bands = ['Critical', 'High', 'Medium', 'Low'];
const summary = [
  '<!-- Generated from risk-register.json. Do not edit. -->',
  '',
  '# Risk assessment summary',
  '',
  `As of ${data.asOf}. Ordinal scenario assumptions. Target residuals are all **not yet verified**.`,
  '',
  '| Severity band | Inherent | Target residual (not yet verified) |',
  '| --- | ---: | ---: |',
  ...bands.map(
    (b) =>
      `| ${b} | ${data.risks.filter((r) => r.band === b).length} | ${data.risks.filter((r) => r.residual.band === b).length} |`,
  ),
  `| Total | ${data.risks.length} | ${data.risks.length} |`,
  '',
  '![Ordinal severity matrix and risk counts](risk-heat-map.png)',
  '',
  '| ID | Risk | Inherent L×I | Severity band | Target residual L×I | Band (not yet verified) |',
  '| --- | --- | --- | --- | --- | --- |',
  ...data.risks.map(
    (r) =>
      `| ${r.id} | ${r.title} | ${r.likelihood}×${r.impact}=${r.score} | ${r.band} | ${r.residual.likelihood}×${r.residual.impact}=${r.residual.score} | ${r.residual.band} |`,
  ),
  '',
].join('\n');
writeFileSync(join(output, 'risk-summary.md'), summary);
if (values['preview-dir']) {
  mkdirSync(values['preview-dir'], { recursive: true });
  for (const [sheet, range, name] of [
    [register, 'A5:J7', 'register'],
    [register, 'K5:R7', 'register-controls'],
    [register, 'S5:AA7', 'register-residual'],
    [treatment, 'A5:J7', 'treatment'],
    [method, 'A5:B12', 'method'],
  ]) {
    const rendered = await workbook.render({
      sheetName: sheet.name,
      range,
      scale: 1,
      format: 'png',
    });
    writeFileSync(
      join(values['preview-dir'], `${name}.png`),
      new Uint8Array(await rendered.arrayBuffer()),
    );
  }
  console.log(
    (
      await workbook.inspect({
        kind: 'match',
        searchTerm: '#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A|#NUM!',
        options: { useRegex: true, maxResults: 20 },
        summary: 'Formula error scan',
      })
    ).ndjson,
  );
}
await (
  await SpreadsheetFile.exportXlsx(workbook)
).save(join(output, 'risk-register-and-treatment-plan.xlsx'));
rmSync(join(output, 'risk-register-and-treatment-plan.xlsx.inspect.ndjson'), {
  force: true,
});
console.log('Generated risk workbook');
