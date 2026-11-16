// Guards the N6 critical evaluation (docs/coursework/critical-evaluation.md and
// its parts) against structural drift: a document that has gone missing, a
// repository file or risk ID that does not exist, a source key that resolves
// nowhere, and a results placeholder for ticket #31 that has been removed
// without real results taking its place. It reads structure only. It cannot
// tell whether a comparison is fair or a claim is true.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: { root: { type: 'string', default: '.' } },
});
const root = resolve(values.root);
const documents = [
  'docs/coursework/critical-evaluation.md',
  'docs/coursework/evaluation-authentication.md',
  'docs/coursework/evaluation-encryption.md',
  'docs/coursework/evaluation-assessment.md',
  'docs/coursework/evaluation-sources.md',
];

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
  console.log('critical evaluation check passed');
}

for (const path of documents) {
  if (!existsSync(resolve(root, path))) fail(`${path}: file is missing`);
}
if (failures.length > 0) finish();

const read = (path) => readFileSync(resolve(root, path), 'utf8');
const texts = Object.fromEntries(documents.map((path) => [path, read(path)]));
const sourcesPath = 'docs/coursework/evaluation-sources.md';
const proseDocuments = documents.filter((path) => path !== sourcesPath);

for (const path of proseDocuments) {
  const citedPaths = [
    ...texts[path].matchAll(
      /`((?:docs|apps|infra|scripts|tests)\/[^`\s#:]+\.[A-Za-z0-9]+)(?:[#:][^`]*)?`/g,
    ),
  ].map((match) => match[1]);
  for (const cited of new Set(citedPaths)) {
    if (!existsSync(resolve(root, cited))) {
      fail(`${path}: cited file does not exist: ${cited}`);
    }
  }
}

const definedSources = new Set(
  [...texts[sourcesPath].matchAll(/^## (E\d{2})\b/gm)].map((m) => m[1]),
);
for (const path of proseDocuments) {
  for (const key of new Set(
    [...texts[path].matchAll(/\[(E\d{2})\]/g)].map((m) => m[1]),
  )) {
    if (!definedSources.has(key)) {
      fail(`${path}: source ${key} is cited but not defined in ${sourcesPath}`);
    }
  }
}

const registerPath = 'docs/coursework/risk-register.json';
if (!existsSync(resolve(root, registerPath))) {
  fail(`${registerPath}: file is missing`);
} else {
  const register = JSON.parse(read(registerPath));
  const riskIds = new Set(register.risks.map((risk) => risk.id));
  for (const path of proseDocuments) {
    for (const id of new Set(
      [...texts[path].matchAll(/\bR\d{2}\b/g)].map((m) => m[0]),
    )) {
      if (!riskIds.has(id)) {
        fail(`${path}: risk ${id} is not in ${registerPath}`);
      }
    }
  }
}

for (const path of proseDocuments) {
  const prose = texts[path].replace(/```[\s\S]*?```/g, '');
  for (const term of avoidedTerms) {
    const pattern = new RegExp(`\\b${term}\\b`, term === 'Moderate' ? '' : 'i');
    if (pattern.test(prose))
      fail(`${path}: uses glossary-avoided term "${term}"`);
  }
}

// Ticket #31 has produced no scan or review results. Until it does, the
// assessment comparison must keep its marked placeholder, and nothing may be
// presented as a result. Replace the placeholder with the real results (and
// retire this rule) when #31 delivers them.
if (!/PENDING #31/.test(texts['docs/coursework/evaluation-assessment.md'])) {
  fail(
    'docs/coursework/evaluation-assessment.md: the "PENDING #31" results placeholder is missing',
  );
}

finish();
