// Public, exactly pinned build-time dependencies; see risk-assessment.md.
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';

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
const workbook = new ExcelJS.Workbook();
workbook.calcProperties.fullCalcOnLoad = true;
const matrix = workbook.addWorksheet('Matrix and heat map');
const register = workbook.addWorksheet('Risk register');
const treatment = workbook.addWorksheet('Treatment plan');
const method = workbook.addWorksheet('Method and key');
const last = data.risks.length + 5;
const bands = ['Critical', 'High', 'Medium', 'Low'];
const colors = {
  Low: 'DCEBDC',
  Medium: 'F7EDB0',
  High: 'F7CCA1',
  Critical: 'E8A6A8',
};
const severity = (score) =>
  score >= 17
    ? 'Critical'
    : score >= 10
      ? 'High'
      : score >= 5
        ? 'Medium'
        : 'Low';
const formula = (expression, result) => ({ formula: expression, result });
const countBand = (band, residual = false) =>
  data.risks.filter((r) => (residual ? r.residual : r).band === band).length;
const countAt = (likelihood, impact, residual = false) =>
  data.risks.filter((r) => {
    const rating = residual ? r.residual : r;
    return rating.likelihood === likelihood && rating.impact === impact;
  }).length;
register.getRow(5).values = [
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
];
treatment.getRow(5).values = [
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
];
for (const [index, risk] of data.risks.entries()) {
  const row = index + 6;
  const t = risk.treatment;
  const r = risk.residual;
  register.getRow(row).values = [
    risk.id,
    risk.title,
    risk.assets,
    risk.threat,
    risk.vulnerability,
    risk.existingControls,
    risk.likelihood,
    risk.impact,
    formula(`G${row}*H${row}`, risk.score),
    formula(
      `IF(I${row}>=17,"Critical",IF(I${row}>=10,"High",IF(I${row}>=5,"Medium","Low")))`,
      risk.band,
    ),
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
    formula(`S${row}*T${row}`, r.score),
    formula(
      `IF(U${row}>=17,"Critical",IF(U${row}>=10,"High",IF(U${row}>=5,"Medium","Low")))`,
      r.band,
    ),
    r.status,
    r.control,
    r.evidence.join('\n') || 'No verification evidence claimed',
    r.acceptance,
    risk.baseline,
  ];
  const links = [
    'A',
    'B',
    'J',
    'L',
    'M',
    'N',
    'O',
    'P',
    'Q',
    null,
    null,
    'U',
    'V',
    'W',
    'R',
  ];
  treatment.getRow(row).values = links.map((col) => {
    if (col === null) return null;
    const value = register.getCell(`${col}${row}`).value;
    return formula(
      `'Risk register'!${col}${row}`,
      value && typeof value === 'object' && 'formula' in value
        ? value.result
        : value,
    );
  });
  treatment.getCell(`J${row}`).value = t?.verification ?? '';
  treatment.getCell(`K${row}`).value = t?.status ?? 'No treatment proposed';
}
matrix.getRow(5).values = [
  'Severity band',
  'Inherent count',
  'Target residual count',
];
for (const [i, band] of bands.entries()) {
  const row = i + 6;
  matrix.getRow(row).values = [
    band,
    formula(`COUNTIF('Risk register'!J6:J${last},A${row})`, countBand(band)),
    formula(
      `COUNTIF('Risk register'!V6:V${last},A${row})`,
      countBand(band, true),
    ),
  ];
}
matrix.getRow(10).values = [
  'Total',
  formula('SUM(B6:B9)', data.risks.length),
  formula('SUM(C6:C9)', data.risks.length),
];
matrix.getCell('A12').value = 'Local severity matrix: likelihood × impact';
matrix.getCell('H12').value = 'Inherent counts (risks)';
matrix.getCell('A21').value =
  'Target residual counts (risks): not yet verified';
for (const [startRow, startCol, kind] of [
  [13, 1, 'score'],
  [13, 7, 'inherent'],
  [22, 1, 'residual'],
]) {
  for (let col = 0; col <= 5; col++)
    matrix.getCell(startRow, startCol + col).value = col || 'L / I';
  for (let offset = 0; offset < 5; offset++) {
    const likelihood = 5 - offset;
    const row = startRow + 1 + offset;
    matrix.getCell(row, startCol).value = likelihood;
    for (let impact = 1; impact <= 5; impact++) {
      const cell = matrix.getCell(row, startCol + impact);
      const residual = kind === 'residual';
      cell.value =
        kind === 'score'
          ? likelihood * impact
          : formula(
              `COUNTIFS('Risk register'!${residual ? 'S' : 'G'}6:${residual ? 'S' : 'G'}${last},${likelihood},'Risk register'!${residual ? 'T' : 'H'}6:${residual ? 'T' : 'H'}${last},${impact})`,
              countAt(likelihood, impact, residual),
            );
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: colors[severity(likelihood * impact)] },
      };
      cell.font = {
        name: 'Arial',
        size: 12,
        bold: true,
        color: { argb: '17243A' },
      };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
    }
    matrix.getRow(row).height = 38;
  }
}
matrix.getCell('H22').value = 'Severity band';
matrix.getCell('I22').value = 'Score range';
for (const [i, [band, range]] of Object.entries(data.method.bands).entries()) {
  matrix.getCell(`H${i + 23}`).value = band;
  matrix.getCell(`I${i + 23}`).value = range.join('–');
  for (const col of ['H', 'I'])
    matrix.getCell(`${col}${i + 23}`).fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: colors[band] },
    };
}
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

for (const [index, row] of methodRows.entries())
  method.getRow(index + 5).values = row;
function header(sheet, row, first, lastCol) {
  for (let col = first; col <= lastCol; col++) {
    const cell = sheet.getCell(row, col);
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: '253C5B' },
    };
    cell.font = {
      name: 'Arial',
      size: 10,
      bold: true,
      color: { argb: 'FFFFFF' },
    };
    cell.alignment = {
      wrapText: true,
      horizontal: 'center',
      vertical: 'middle',
    };
  }
  sheet.getRow(row).height = 32;
}
for (const [sheet, title] of [
  [matrix, 'Simpsons University risk assessment'],
  [register, 'Risk register'],
  [treatment, 'Treatment plan'],
  [method, 'Method and key'],
]) {
  sheet.views = [
    {
      showGridLines: false,
      ...(sheet === register || sheet === treatment
        ? { state: 'frozen', ySplit: 5 }
        : {}),
    },
  ];
  sheet.eachRow((row) =>
    row.eachCell((cell) => {
      cell.font ??= { name: 'Arial', size: 10, color: { argb: '17243A' } };
      cell.alignment ??= { vertical: 'top', wrapText: true };
    }),
  );
  // Merge only the title/subtitle, keeping the four existing data layouts.
  const end =
    sheet === matrix
      ? 'L'
      : sheet === register
        ? 'AA'
        : sheet === treatment
          ? 'O'
          : 'B';
  sheet.mergeCells(`A2:${end}2`);
  sheet.mergeCells(`A3:${end}3`);
  sheet.getCell('A2').value = title;
  sheet.getCell('A2').font = {
    name: 'Arial',
    size: 14,
    bold: true,
    color: { argb: '17243A' },
  };
  sheet.getCell('A3').value =
    `As of ${data.asOf}. Ordinal planning assumptions. All residual reductions not yet verified.`;
  sheet.getCell('A3').font = {
    name: 'Arial',
    size: 10,
    italic: true,
    color: { argb: '475569' },
  };
  sheet.getRow(2).height = 24;
  sheet.getRow(3).height = 30;
}
for (const [sheet, columns, name] of [
  [register, 27, 'RiskRegister'],
  [treatment, 15, 'RiskTreatment'],
]) {
  sheet.columns.forEach((col) => (col.width = 34));
  sheet.getColumn(1).width = 9;
  const rows = Array.from({ length: data.risks.length }, (_, i) =>
    sheet.getRow(i + 6).values.slice(1),
  );
  sheet.addTable({
    name,
    ref: 'A5',
    headerRow: true,
    columns: Array.from({ length: columns }, (_, i) => ({
      name: sheet.getCell(5, i + 1).value,
      filterButton: true,
    })),
    rows,
    style: { theme: 'TableStyleMedium2', showRowStripes: false },
  });
  header(sheet, 5, 1, columns);
  sheet.properties.tabColor = { argb: '253C5B' };
}
for (const col of ['G', 'H', 'I', 'S', 'T', 'U'])
  register.getColumn(col).width = 12;
for (const col of ['J', 'L', 'O', 'P', 'Q', 'V', 'W'])
  register.getColumn(col).width = 21;
for (const col of ['F', 'K', 'M', 'R', 'X', 'Y', 'Z'])
  register.getColumn(col).width = 55;
for (const col of ['E', 'J', 'O']) treatment.getColumn(col).width = 60;
for (const col of ['C', 'D', 'G', 'H', 'I', 'K', 'L', 'M', 'N'])
  treatment.getColumn(col).width = 22;
for (let row = 6; row <= last; row++) {
  register.getCell(`Q${row}`).numFmt = 'yyyy-mm-dd';
  treatment.getCell(`I${row}`).numFmt = 'yyyy-mm-dd';
  for (const col of ['G', 'H', 'S', 'T'])
    register.getCell(`${col}${row}`).dataValidation = {
      type: 'whole',
      operator: 'between',
      formulae: [1, 5],
      showErrorMessage: true,
    };
}
for (const [sheet, col] of [
  [register, 'J'],
  [register, 'V'],
  [treatment, 'C'],
  [treatment, 'M'],
]) {
  for (const [name, color] of Object.entries(colors))
    sheet.addConditionalFormatting({
      ref: `${col}6:${col}${last}`,
      rules: [
        {
          type: 'containsText',
          operator: 'containsText',
          text: name,
          formulae: [`NOT(ISERROR(SEARCH("${name}",${col}6)))`],
          style: {
            fill: {
              type: 'pattern',
              pattern: 'solid',
              bgColor: { argb: color },
            },
            font: { bold: true, color: { argb: '17243A' } },
          },
        },
      ],
    });
}
matrix.columns.forEach((col) => (col.width = 15));
matrix.getColumn('A').width = 24;
for (const col of ['B', 'C']) matrix.getColumn(col).width = 24;
header(matrix, 5, 1, 3);
header(matrix, 13, 1, 6);
header(matrix, 13, 7, 12);
header(matrix, 22, 1, 6);
header(matrix, 22, 8, 9);
method.getColumn('A').width = 30;
method.getColumn('B').width = 115;
method.getCell('B9').numFmt = 'yyyy-mm-dd';
method.properties.tabColor = { argb: '64748B' };
// ExcelJS has no layout or formula engine. Size wrapped rows conservatively and
// cache results from validated source ratings, retaining formulas for Excel/Calc.
for (const sheet of [register, treatment, method])
  sheet.eachRow((row, index) => {
    if (index < (sheet === method ? 5 : 6)) return;
    let lines = 1;
    row.eachCell((cell) => {
      const value =
        cell.value && typeof cell.value === 'object' && 'formula' in cell.value
          ? cell.value.result
          : cell.value;
      if (!(value instanceof Date))
        lines = Math.max(
          lines,
          ...String(value ?? '')
            .split('\n')
            .map((line) =>
              Math.ceil(
                line.length / Math.max(1, sheet.getColumn(cell.col).width - 3),
              ),
            ),
        );
    });
    row.height = Math.min(409, Math.max(30, lines * 15 + 10));
  });
const output = resolve(
  values['output-dir'] ?? join(root, 'docs/coursework/generated'),
);
mkdirSync(output, { recursive: true });
const escapeXml = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const text = (x, y, value, size = 14) =>
  `<text x="${x}" y="${y}" font-size="${size}">${escapeXml(value)}</text>`;
let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="900"><rect width="1280" height="900" fill="white"/><g font-family="Arial, sans-serif" fill="#17243A">`;
svg +=
  text(24, 34, 'Simpsons University risk assessment', 24) +
  text(
    24,
    60,
    `As of ${data.asOf}. Ordinal planning assumptions. Target residuals: not yet verified.`,
  );
svg +=
  text(24, 104, 'Severity band') +
  text(220, 104, 'Inherent') +
  text(360, 104, 'Target residual');
for (const [i, band] of bands.entries())
  svg +=
    text(24, 132 + i * 24, band) +
    text(220, 132 + i * 24, countBand(band)) +
    text(360, 132 + i * 24, countBand(band, true));
svg += text(24, 236, `Total: ${data.risks.length} risks`);
for (const [x, y, title, kind] of [
  [24, 280, 'Local severity matrix: likelihood × impact', 'score'],
  [654, 280, 'Inherent counts (risks)', 'inherent'],
  [24, 600, 'Target residual counts: not yet verified', 'residual'],
]) {
  svg += text(x, y, title, 17);
  svg += text(x, y + 26, 'L / I');
  for (let impact = 1; impact <= 5; impact++)
    svg += text(x + 70 + (impact - 1) * 94, y + 26, impact);
  for (let offset = 0; offset < 5; offset++) {
    const likelihood = 5 - offset;
    svg += text(x + 10, y + 60 + offset * 45, likelihood);
    for (let impact = 1; impact <= 5; impact++) {
      const cx = x + 48 + (impact - 1) * 94,
        cy = y + 36 + offset * 45;
      svg += `<rect x="${cx}" y="${cy}" width="94" height="45" fill="#${colors[severity(likelihood * impact)]}"/>`;
      svg += text(
        cx + 40,
        cy + 28,
        kind === 'score'
          ? likelihood * impact
          : countAt(likelihood, impact, kind === 'residual'),
        16,
      );
    }
  }
}
svg += text(654, 600, 'Severity bands', 17);
for (const [i, [band, range]] of Object.entries(data.method.bands).entries()) {
  svg += `<rect x="654" y="${620 + i * 45}" width="300" height="45" fill="#${colors[band]}"/>`;
  svg +=
    text(666, 648 + i * 45, band) + text(840, 648 + i * 45, range.join('–'));
}
svg += '</g></svg>';
await sharp(Buffer.from(svg)).png().toFile(join(output, 'risk-heat-map.png'));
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
  // Portable visual QA of each sheet's data without an office installation.
  for (const sheet of workbook.worksheets) {
    const rows = [];
    sheet.eachRow((row, index) => {
      if (index >= 5 && index <= 7)
        rows.push(
          row.values
            .slice(1)
            .map((v) =>
              v && typeof v === 'object' && 'formula' in v ? v.result : v,
            ),
        );
    });
    let preview =
      '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="white"/><g font-family="Arial" fill="#17243A">' +
      text(20, 30, sheet.name, 22);
    for (const [r, row] of rows.entries())
      for (const [c, value] of row.entries()) {
        const x = 20 + c * 190,
          y = 70 + r * 260;
        if (x > 1500) break;
        const words = String(value ?? '').split(/\s+/);
        let line = '',
          n = 0;
        for (const word of words) {
          if ((line + ' ' + word).length > 22) {
            preview += text(x, y + n++ * 17, line, 12);
            line = word;
          } else line += (line ? ' ' : '') + word;
        }
        preview += text(x, y + n * 17, line, 12);
      }
    await sharp(Buffer.from(preview + '</g></svg>'))
      .png()
      .toFile(
        join(values['preview-dir'], `${sheet.name.replaceAll(' ', '-')}.png`),
      );
  }
}
await workbook.xlsx.writeFile(
  join(output, 'risk-register-and-treatment-plan.xlsx'),
);
console.log('Generated risk workbook');
