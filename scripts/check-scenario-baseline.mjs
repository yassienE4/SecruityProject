// Guards docs/coursework/scenario-baseline.md against the three ways a
// compliance mapping goes wrong: an assumption presented as a fact, a control
// claimed with no repository evidence behind it, and a source key that points
// nowhere. It reads the document; it does not judge whether the prose is right.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: { root: { type: 'string', default: '.' } },
});
const root = resolve(values.root);
const baselinePath = 'docs/coursework/scenario-baseline.md';
const sourcesPath = 'docs/coursework/scenario-sources.md';
const complianceStatuses = [
  'Implemented locally',
  'Planned data-center design',
  'Not implemented',
];
const workloadClasses = ['Critical workload', 'Non-critical workload'];
// Terms docs/coursework/GLOSSARY.md lists under "Avoid".
const avoidedTerms = [
  'DR site',
  'failover cloud',
  'backup site',
  'Moderate',
  'risk list',
  'risk log',
  'action plan',
  'remediation list',
  'accountable person',
  'descoped',
  'out of scope',
  'fictional Egyptian university',
];

const failures = [];
const fail = (message) => failures.push(message);

function finish() {
  if (failures.length > 0) {
    console.error(failures.map((message) => `- ${message}`).join('\n'));
    process.exit(1);
  }
  console.log('scenario baseline check passed');
}

if (!existsSync(resolve(root, baselinePath))) {
  fail(`${baselinePath}: file is missing`);
  finish();
}

const baseline = readFileSync(resolve(root, baselinePath), 'utf8');

const rowsWithPrefix = (prefix) =>
  baseline
    .split('\n')
    .filter((line) => new RegExp(`^\\| ${prefix}\\d{2} `).test(line))
    .map((line) => {
      const cells = line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim());
      return { id: cells[0], cells, line };
    });

const assumptions = rowsWithPrefix('A');
if (assumptions.length === 0) fail('no assumption rows (A01...) found');
for (const row of assumptions) {
  if (!row.cells.includes('Assumption')) {
    fail(`${row.id}: not labelled "Assumption"`);
  }
}

const assets = rowsWithPrefix('AS');
if (assets.length === 0) fail('no asset rows (AS01...) found');
for (const row of assets) {
  if (!row.cells.some((cell) => workloadClasses.includes(cell))) {
    fail(`${row.id}: not classified as a critical or non-critical workload`);
  }
}

const citedPaths = [
  ...baseline.matchAll(
    /`((?:docs|apps|infra|scripts|tests)\/[^`\s#:]+\.[A-Za-z0-9]+)(?:[#:][^`]*)?`/g,
  ),
].map((match) => match[1]);
for (const path of new Set(citedPaths)) {
  if (!existsSync(resolve(root, path))) {
    fail(`cited file does not exist: ${path}`);
  }
}

const compliance = [...rowsWithPrefix('GD'), ...rowsWithPrefix('FE')];
if (compliance.length === 0)
  fail('no compliance rows (GD01..., FE01...) found');
for (const row of compliance) {
  const status = row.cells.at(-1);
  if (!complianceStatuses.includes(status)) {
    fail(
      `${row.id}: status "${status}" is not one of ${complianceStatuses.join(', ')}`,
    );
  } else if (
    status === 'Implemented locally' &&
    !/`(?:docs|apps|infra|scripts|tests)\//.test(row.line)
  ) {
    fail(
      `${row.id}: claimed "Implemented locally" but cites no repository file`,
    );
  }
}

const sourceKeys = new Set(
  [...baseline.matchAll(/\[(C\d{2})\]/g)].map((match) => match[1]),
);
const sourcesFile = resolve(root, sourcesPath);
if (!existsSync(sourcesFile)) {
  fail(`${sourcesPath}: file is missing`);
} else {
  const defined = new Set(
    [...readFileSync(sourcesFile, 'utf8').matchAll(/^## (C\d{2})\b/gm)].map(
      (match) => match[1],
    ),
  );
  for (const key of sourceKeys) {
    if (!defined.has(key))
      fail(`source ${key} is cited but not defined in ${sourcesPath}`);
  }
}

const diagrams = [...baseline.matchAll(/```mermaid\n([\s\S]*?)```/g)].map(
  (m) => m[1],
);
if (diagrams.length === 0) {
  fail('no mermaid data-flow diagram found');
} else if (!diagrams.some((d) => /^\s*subgraph .*trust boundary/im.test(d))) {
  fail('no diagram subgraph is labelled as a trust boundary');
}

if (!/no certification is claimed/i.test(baseline)) {
  fail('does not state "No certification is claimed"');
}
if (!/state-specific/i.test(baseline)) {
  fail('does not address state-specific privacy laws');
}

const prose = baseline.replace(/```[\s\S]*?```/g, '');
for (const term of avoidedTerms) {
  const pattern = new RegExp(`\\b${term}\\b`, term === 'Moderate' ? '' : 'i');
  if (pattern.test(prose)) fail(`uses glossary-avoided term "${term}"`);
}

finish();
