// Traceability only: file existence and coverage do not prove control efficacy.
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: { root: { type: 'string', default: '.' } },
});
const root = resolve(values.root);
const planPath = 'docs/coursework/mitigation-plan.md';
const failures = [];
try {
  const { risks } = JSON.parse(
    readFileSync(resolve(root, 'docs/coursework/risk-register.json'), 'utf8'),
  );
  const documents = new Map();
  for (const name of [
    'mitigation-plan',
    'data-center-recommendations',
    'cloud-integration',
    'business-continuity',
    'mitigation-sources',
  ]) {
    const path = `docs/coursework/${name}.md`;
    try {
      documents.set(path, readFileSync(resolve(root, path), 'utf8'));
    } catch {
      failures.push(`${path}: recommendation file missing`);
    }
  }
  for (const [path, document] of documents) {
    const references = [
      ...[...document.matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)/g)].map((m) => ({
        target: m[1],
        base: dirname(resolve(root, path)),
      })),
      ...[
        ...document.matchAll(/`((?:docs|apps|infra|scripts|tests)\/[^`\s]+)`/g),
      ].map((m) => ({ target: m[1], base: root })),
    ];
    for (const { target, base } of references) {
      if (/^(?:https?:|mailto:|#)/.test(target)) continue;
      const location = resolve(base, target.split('#')[0]);
      const within = relative(root, location);
      try {
        if (
          isAbsolute(target) ||
          within === '..' ||
          within.startsWith('../') ||
          !statSync(location).isFile()
        )
          throw new Error();
      } catch {
        failures.push(
          `${path}: referenced file missing or outside repository: ${target}`,
        );
      }
    }
  }
  const plan = documents.get(planPath) ?? '';
  const entries = [...plan.matchAll(/^\|[ \t]*(R\d{2})[ \t]*\|/gm)].map(
    (m) => m[1],
  );
  const seen = new Set();
  for (const id of entries) {
    if (seen.has(id)) failures.push(`${id}: duplicate mitigation-plan entry`);
    if (!risks.some((risk) => risk.id === id))
      failures.push(`${id}: unknown register ID`);
    seen.add(id);
  }
  const required = risks.filter((risk) =>
    ['Critical', 'High', 'Medium'].includes(risk.band),
  );
  for (const risk of required) {
    if (!entries.includes(risk.id))
      failures.push(`${risk.id}: missing mitigation-plan entry`);
  }
} catch (error) {
  failures.push(error.message);
}
if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log('mitigation plan check passed');
