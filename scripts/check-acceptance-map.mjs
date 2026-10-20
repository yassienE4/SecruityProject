import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    root: { type: 'string', default: '.' },
    standard: { type: 'string' },
  },
});
const root = resolve(values.root);
const read = (path) => readFileSync(resolve(root, path), 'utf8');
const matches = (text, pattern) =>
  [...text.matchAll(pattern)].map((match) => match[0]);
const tableRows = (text, prefix) =>
  text
    .split('\n')
    .filter((line) => new RegExp(`^\\| ${prefix}\\d{2}\\s*\\|`).test(line))
    .map((line) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );

function exactInventory(actual, expected, name) {
  assert.equal(new Set(actual).size, actual.length, `${name}: duplicate ID`);
  assert.deepEqual(
    [...actual].sort(),
    [...expected].sort(),
    `${name}: missing or unexpected ID`,
  );
}

function numbered(prefix, start, end) {
  return Array.from(
    { length: end - start + 1 },
    (_, offset) => `${prefix}${String(start + offset).padStart(2, '0')}`,
  );
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let position = 0; position < text.length; position += 1) {
    const character = text[position];
    if (character === '"') {
      if (quoted && text[position + 1] === '"') {
        cell += '"';
        position += 1;
      } else {
        quoted = !quoted;
      }
    } else if (!quoted && (character === ',' || character === '\n')) {
      row.push(cell.replace(/\r$/, ''));
      cell = '';
      if (character === '\n') {
        rows.push(row);
        row = [];
      }
    } else {
      cell += character;
    }
  }
  assert.ok(!quoted, 'ASVS CSV: unterminated quote');
  if (cell || row.length) rows.push([...row, cell]);
  const header = rows.shift();
  assert.deepEqual(header, [
    'id',
    'level',
    'section',
    'decision',
    'control',
    'evidence',
    'rationale',
    'status',
  ]);
  return rows.map((fields) => {
    assert.equal(
      fields.length,
      header.length,
      'ASVS CSV: incorrect field count',
    );
    return Object.fromEntries(
      header.map((name, index) => [name, fields[index]]),
    );
  });
}

const spec = read('docs/specs/aegis-lms.md');
const traceability = read('docs/security/acceptance-map.md');
const permissions = read('docs/security/permission-map.md');
const applicability = read('docs/security/asvs-applicability.md');
const evidence = new Set(
  tableRows(read('docs/security-verification.md'), 'E').map(
    ([identifier]) => identifier,
  ),
);
const backlog = new Set(
  matches(read('docs/implementation-plan.md'), /B\d{2}(?= —)/g),
);
const tickets = new Set([
  ...matches(read('docs/tickets/aegis-lms.md'), /#\d+(?=\])/g),
  '#1',
]);
const ruleIdentifiers = [
  ...tableRows(permissions, 'P').map(([identifier]) => identifier),
  ...matches(permissions, /^P\d{2}(?= (?:applies|is))/gm),
];
const rules = new Set(ruleIdentifiers);
const workflowIdentifiers = tableRows(permissions, 'W').map(
  ([identifier]) => identifier,
);
const workflows = new Set(workflowIdentifiers);
const stories = tableRows(traceability, 'US');
const parentStories = [...spec.matchAll(/^(\d+)\. As /gm)].map(
  (match) => `US${match[1].padStart(2, '0')}`,
);

exactInventory(parentStories, numbered('US', 1, 76), 'parent stories');
exactInventory(
  stories.map(([identifier]) => identifier),
  parentStories,
  'story coverage',
);
exactInventory(
  tableRows(traceability, 'C').map(([identifier]) => identifier),
  numbered('C', 1, 16),
  'proposal sections',
);
exactInventory(
  tableRows(traceability, 'B').map(([identifier]) => identifier),
  [...backlog],
  'backlog crosswalk',
);
exactInventory(ruleIdentifiers, numbered('P', 0, 34), 'permission rules');
exactInventory(workflowIdentifiers, numbered('W', 1, 8), 'workflow cases');

function checkReferences(text) {
  for (const [pattern, known, name] of [
    [/E\d{2}/g, evidence, 'evidence'],
    [/B\d{2}/g, backlog, 'backlog'],
    [/P\d{2}/g, rules, 'permission'],
    [/W\d{2}/g, workflows, 'workflow'],
    [/#\d+/g, tickets, 'ticket'],
  ]) {
    for (const identifier of matches(text, pattern)) {
      assert.ok(
        known.has(identifier),
        `unknown ${name} reference ${identifier}`,
      );
    }
  }
}

for (const row of stories) {
  assert.equal(row.length, 6, `${row[0]}: incorrect column count`);
  for (const [index, pattern] of [
    [1, /#\d+/],
    [2, /B\d{2}/],
    [3, /P\d{2}/],
    [5, /E\d{2}/],
  ]) {
    assert.match(
      row[index],
      pattern,
      `${row[0]}: missing mapping in column ${index}`,
    );
  }
  assert.ok(row[4].length > 20, `${row[0]}: missing acceptance obligation`);
}
for (const row of tableRows(traceability, 'C')) {
  assert.equal(row.length, 5, `${row[0]}: incorrect column count`);
  assert.match(row[2], /#\d+/, `${row[0]}: missing ticket`);
  assert.match(row[3], /B\d{2}/, `${row[0]}: missing backlog`);
  assert.match(row[4], /E\d{2}/, `${row[0]}: missing evidence`);
}
for (const row of tableRows(traceability, 'B')) {
  assert.equal(row.length, 2, `${row[0]}: incorrect crosswalk column count`);
  assert.match(row[1], /#\d+/, `${row[0]}: missing crosswalk ticket`);
}
for (const row of tableRows(permissions, 'P')) {
  assert.equal(row.length, 5, `${row[0]}: incorrect column count`);
  assert.ok(
    row.slice(1).every((cell) => cell.length > 0 && cell !== '—'),
    `${row[0]}: incomplete action/scope/relationship/denial`,
  );
  assert.match(row[4], /E\d{2}/, `${row[0]}: missing evidence`);
}
for (const row of tableRows(permissions, 'W')) {
  assert.equal(row.length, 4, `${row[0]}: incorrect column count`);
  assert.match(row[3], /P\d{2}/, `${row[0]}: missing permission`);
  assert.match(row[3], /#\d+/, `${row[0]}: missing ticket`);
  assert.match(row[3], /E\d{2}/, `${row[0]}: missing evidence`);
}
checkReferences(traceability);
checkReferences(permissions);
checkReferences(applicability);
for (const identifier of evidence)
  assert.ok(
    traceability.includes(identifier),
    `unmapped checkpoint ${identifier}`,
  );
for (const identifier of tickets) {
  if (identifier !== '#1')
    assert.ok(
      matches(traceability, /#\d+/g).includes(identifier),
      `unmapped ticket ${identifier}`,
    );
}

const requirements = parseCsv(read('docs/security/asvs-5.0.0.csv'));
assert.equal(
  requirements.length,
  345,
  'ASVS inventory: expected all 345 authoritative requirements',
);
exactInventory(
  requirements.map((row) => row.id),
  [...new Set(requirements.map((row) => row.id))],
  'ASVS requirements',
);
const inventory = requirements
  .map((row) => [row.id, Number(row.level), row.section])
  .sort((left, right) => left[0].localeCompare(right[0]));
assert.equal(
  createHash('sha256').update(JSON.stringify(inventory)).digest('hex'),
  '20cc597942718f6e2bb7874ac4548a811925f4bd2695fe615603244efb79481e',
  'ASVS ID/level/section inventory differs from authoritative v5.0.0 source',
);
const controlDefinitions = [
  ...applicability.matchAll(/^### (S\d{2}) — /gm),
].map((match) => match[1]);
assert.ok(
  controlDefinitions.length,
  'ASVS: missing intended control definitions',
);
assert.equal(
  new Set(controlDefinitions).size,
  controlDefinitions.length,
  'ASVS: duplicate control definition',
);
const controls = new Set(controlDefinitions);
for (const requirement of requirements) {
  assert.match(requirement.id, /^v5\.0\.0-\d+\.\d+\.\d+$/);
  assert.ok(
    ['selected', 'not-applicable', 'not-selected'].includes(
      requirement.decision,
    ),
    `${requirement.id}: invalid decision`,
  );
  assert.ok(
    requirement.rationale.length > 15,
    `${requirement.id}: missing rationale`,
  );
  if (requirement.decision === 'selected') {
    assert.equal(
      requirement.status,
      'planned',
      `${requirement.id}: selection is not passed evidence`,
    );
    const references = matches(requirement.control, /S\d{2}/g);
    assert.ok(references.length, `${requirement.id}: missing intended control`);
    for (const control of references)
      assert.ok(
        controls.has(control),
        `${requirement.id}: unknown control ${control}`,
      );
    assert.match(
      requirement.evidence,
      /E\d{2}/,
      `${requirement.id}: missing evidence`,
    );
    checkReferences(requirement.evidence);
  } else {
    assert.equal(
      requirement.status,
      requirement.decision === 'not-applicable'
        ? 'not-applicable-with-reason'
        : 'not-selected',
    );
  }
}
if (values.standard) {
  const bytes = readFileSync(resolve(values.standard));
  const sourceHash = createHash('sha256').update(bytes).digest('hex');
  assert.ok(
    applicability.includes(`Source SHA-256: ${sourceHash}`),
    'ASVS upstream file hash differs from recorded source',
  );
  const upstream = JSON.parse(bytes).requirements.map((row) => [
    `v5.0.0-${row.req_id.slice(1)}`,
    Number(row.L),
    `${row.section_id} ${row.section_name}`,
  ]);
  assert.deepEqual(
    inventory,
    upstream.sort((left, right) => left[0].localeCompare(right[0])),
    'ASVS differs from supplied official source',
  );
}
console.log(
  `Acceptance map valid: ${stories.length} stories, 16 proposal commitments, ${backlog.size} backlog items, 34 tickets, ${evidence.size} checkpoints, ${rules.size} permission rules, ${workflows.size} workflow cases, ${requirements.length} exact ASVS IDs. Structure only; workflow evidence remains planned.`,
);
