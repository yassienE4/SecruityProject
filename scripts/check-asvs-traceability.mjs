// Guards docs/security/asvs-traceability.csv, the per-requirement assessment of
// every ASVS 5.0.0 requirement selected in docs/security/asvs-5.0.0.csv.
//
// The selection file records *what was chosen* and stays `planned`
// (check-acceptance-map.mjs enforces that). This file records *what the
// assessment found*, in a vocabulary that cannot claim verification:
//
//   test-evidenced  an automated test or a recorded run asserts it
//   documented      a documentation requirement met by the cited document
//   partial         some aspect evidenced; the note says what is missing
//   unverified      no evidence, or an open GAP-ASVS item
//   failed          checked and not met
//
// It checks that the record is complete and resolves, not that a cited test
// proves the requirement.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: { root: { type: 'string', default: '.' } },
});
const root = resolve(values.root);
const assessments = [
  'test-evidenced',
  'documented',
  'partial',
  'unverified',
  'failed',
];

/** RFC 4180 records: quoted fields may hold commas, quotes and newlines. */
function parseCsv(text) {
  const records = [];
  let record = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index++;
      } else if (character === '"') quoted = false;
      else field += character;
    } else if (character === '"') quoted = true;
    else if (character === ',') {
      record.push(field);
      field = '';
    } else if (character === '\n') {
      record.push(field);
      records.push(record);
      record = [];
      field = '';
    } else if (character !== '\r') field += character;
  }
  if (field || record.length) records.push([...record, field]);
  const [names, ...rows] = records;
  return rows.map((row) =>
    Object.fromEntries(names.map((name, index) => [name, row[index] ?? ''])),
  );
}

const read = (path) => readFileSync(join(root, path), 'utf8');
const selected = new Map(
  parseCsv(read('docs/security/asvs-5.0.0.csv'))
    .filter((row) => row.decision === 'selected')
    .map((row) => [row.id, row.control]),
);
const rows = parseCsv(read('docs/security/asvs-traceability.csv'));

const isTest = (path) =>
  /(^|\/)(test|tests)\/|\.(spec|test)\.(ts|mjs)$/.test(path) ||
  /^scripts\/.+\.mjs$/.test(path);
const isEvidenceRecord = (path) =>
  /^docs\/security\/[^/]+-evidence\.md$/.test(path);
const isDocument = (path) => path.endsWith('.md');

const failures = [];
const seen = new Set();
const counts = Object.fromEntries(assessments.map((name) => [name, 0]));
for (const row of rows) {
  const where = row.id || '(row without id)';
  if (seen.has(row.id)) failures.push(`${where}: duplicate row`);
  seen.add(row.id);
  if (!selected.has(row.id)) {
    failures.push(`${where}: not a selected requirement`);
    continue;
  }
  if (row.control !== selected.get(row.id))
    failures.push(
      `${where}: control ${row.control} differs from the selection ${selected.get(row.id)}`,
    );
  if (!assessments.includes(row.assessment)) {
    failures.push(`${where}: invalid assessment "${row.assessment}"`);
    continue;
  }
  counts[row.assessment]++;
  const evidence = row.evidence.split(';').filter(Boolean);
  for (const path of evidence)
    if (!existsSync(join(root, path)))
      failures.push(`${where}: ${path} does not exist`);
  if (
    row.assessment === 'test-evidenced' &&
    !evidence.some((path) => isTest(path) || isEvidenceRecord(path))
  )
    failures.push(
      `${where}: test-evidenced but cites no test or evidence record`,
    );
  if (row.assessment === 'documented' && !evidence.some(isDocument))
    failures.push(`${where}: documented row cites no document`);
  if (
    !['test-evidenced', 'documented'].includes(row.assessment) &&
    !row.note.trim()
  )
    failures.push(`${where}: ${row.assessment} row needs a note`);
}
for (const id of selected.keys())
  if (!seen.has(id)) failures.push(`${id}: no traceability row`);

if (failures.length > 0) {
  console.error(failures.map((failure) => `- ${failure}`).join('\n'));
  process.exit(1);
}
console.log(
  `ASVS traceability check passed: ${selected.size} selected requirements; ` +
    assessments.map((name) => `${name} ${counts[name]}`).join(', ') +
    '. A cited test is evidence of a check, not verification of the requirement.',
);
