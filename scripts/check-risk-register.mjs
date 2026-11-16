import { readFileSync, statSync } from 'node:fs';
import { resolve, relative, isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: { root: { type: 'string', default: '.' } },
});
const root = resolve(values.root);
const data = JSON.parse(
  readFileSync(resolve(root, 'docs/coursework/risk-register.json'), 'utf8'),
);
const failures = [];
for (const [key, bounds] of Object.entries({
  Low: [1, 4],
  Medium: [5, 9],
  High: [10, 16],
  Critical: [17, 25],
})) {
  if (JSON.stringify(data.method?.bands?.[key]) !== JSON.stringify(bounds))
    failures.push(`severity band ${key} key must be ${bounds}`);
}
const band = (score) =>
  score >= 17
    ? 'Critical'
    : score >= 10
      ? 'High'
      : score >= 5
        ? 'Medium'
        : 'Low';
const fictionalPeople = [
  'Marge Simpson',
  'Montgomery Burns',
  'Lisa Simpson',
  'Seymour Skinner',
  'Professor Frink',
  'Waylon Smithers',
  'Edna Krabappel',
];
const ids = new Set();
for (let n = 1; n <= 14; n++) {
  const id = `R${String(n).padStart(2, '0')}`;
  if (!data.risks.some((risk) => risk.id === id))
    failures.push(`${id}: original risk missing`);
}
function checkEvidence(id, paths) {
  if (!Array.isArray(paths) || !paths.length) {
    failures.push(`${id}: evidence references required`);
    return;
  }
  for (const path of paths) {
    const location = typeof path === 'string' ? resolve(root, path) : root;
    const within = relative(root, location);
    try {
      if (
        typeof path !== 'string' ||
        isAbsolute(path) ||
        within.startsWith('..') ||
        !statSync(location).isFile()
      )
        throw new Error();
    } catch {
      failures.push(
        `${id}: evidence file missing or outside repository: ${path}`,
      );
    }
  }
}
for (const risk of data.risks) {
  for (const field of [
    'assets',
    'threat',
    'vulnerability',
    'existingControls',
    'ratingRationale',
    'title',
    'baseline',
  ]) {
    if (typeof risk[field] !== 'string' || !risk[field].trim())
      failures.push(`${risk.id}: ${field} required`);
  }
  if (ids.has(risk.id)) failures.push(`${risk.id}: duplicate risk ID`);
  ids.add(risk.id);
  if (
    !data.owners.includes(risk.riskOwner) ||
    !fictionalPeople.some((person) =>
      risk.riskOwner.startsWith(`${person} — `),
    ) ||
    !risk.riskOwner.endsWith('(fictional Simpsons University role)')
  )
    failures.push(
      `${risk.id}: risk owner must be a named fictional Simpsons University role`,
    );
  checkEvidence(risk.id, risk.evidence);
  for (const [name, rating] of [
    ['inherent', risk],
    ['residual', risk.residual],
  ]) {
    if (
      ![rating?.likelihood, rating?.impact].every(
        (n) => Number.isInteger(n) && n >= 1 && n <= 5,
      )
    ) {
      failures.push(`${risk.id}: ${name} ordinal inputs must be integers 1–5`);
      continue;
    }
    const score = rating.likelihood * rating.impact;
    if (rating.score !== score)
      failures.push(`${risk.id}: ${name} score must be ${score}`);
    if (rating.band !== band(score))
      failures.push(`${risk.id}: ${name} band must be ${band(score)}`);
  }
  {
    for (const field of [
      'option',
      'plannedControls',
      'priority',
      'costBand',
      'targetDate',
      'verification',
      'status',
    ]) {
      if (
        typeof risk.treatment?.[field] !== 'string' ||
        !risk.treatment[field].trim()
      )
        failures.push(`${risk.id}: treatment ${field} is required`);
    }
    if (risk.treatment) {
      if (
        !['mitigate', 'avoid', 'transfer', 'accept'].includes(
          risk.treatment.option,
        )
      )
        failures.push(`${risk.id}: treatment option invalid`);
      if (!['Low', 'Medium', 'High'].includes(risk.treatment.costBand))
        failures.push(`${risk.id}: treatment cost band invalid`);
      if (!['P1', 'P2', 'P3', 'P4'].includes(risk.treatment.priority))
        failures.push(`${risk.id}: treatment priority invalid`);
      const date = risk.treatment.targetDate;
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        Number.isNaN(Date.parse(date)) ||
        new Date(date).toISOString().slice(0, 10) !== date
      )
        failures.push(`${risk.id}: treatment target date invalid`);
    }
  }
  const residual = risk.residual;
  if (residual?.evidence?.length)
    checkEvidence(`${risk.id}: residual`, residual.evidence);
  if (!['not yet verified', 'verified'].includes(residual?.status))
    failures.push(
      `${risk.id}: residual status must be verified or not yet verified`,
    );
  if (
    residual?.status === 'verified' &&
    (residual.likelihood < risk.likelihood || residual.impact < risk.impact)
  ) {
    if (!residual.control?.trim())
      failures.push(`${risk.id}: residual reduction needs a named control`);
    checkEvidence(`${risk.id}: residual`, residual.evidence);
  }
}
if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log(`risk register check passed: ${data.risks.length} risks`);
