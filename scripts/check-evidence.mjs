// Fails when a docs/security/*-evidence.md row cites a `.local/...` artifact
// that cannot be accounted for. `.local/` is git-ignored, so the tracked
// manifest docs/security/evidence-artifacts.sha256 is the record CI can see:
//
//   <sha256>  .local/path      artifact recorded with its digest
//   LOST  .local/path  .local/replacement
//                              slice-time artifact that was not retained,
//                              with the later recapture that stands beside it
//
// Every cited path must be recorded or declared lost with a recorded
// replacement. Where the file is present (the operator's checkout), its digest
// must still match. `--record` adds present, unrecorded citations; it never
// rewrites a recorded digest and never records a missing file.
// CI has no `.local/`, so by default a recorded path passes without its file;
// `--strict` (an operator's checkout) also requires every recorded file present.
// It checks that the record resolves, not that a log proves its claim.
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    root: { type: 'string', default: '.' },
    record: { type: 'boolean', default: false },
    strict: { type: 'boolean', default: false },
  },
});
const root = resolve(values.root);
const documents = 'docs/security';
const manifestPath = join(documents, 'evidence-artifacts.sha256');

const expand = (path) => {
  const match = /\{([^{}]*)\}/.exec(path);
  if (!match) return [path];
  return match[1]
    .split(',')
    .flatMap((part) =>
      expand(
        path.slice(0, match.index) +
          part +
          path.slice(match.index + match[0].length),
      ),
    );
};

/** Each `.local/...` code span in a document, brace-expanded. */
function citations(text) {
  const cited = [];
  for (const [, span] of text.matchAll(/`([^`\n]+)`/g))
    for (const [path] of span.matchAll(/\.local\/[A-Za-z0-9._{},*/-]+/g))
      cited.push(...expand(path.replace(/[.,]+$/, '')));
  return cited;
}

const recorded = new Map();
const lost = new Map();
const manifestFile = join(root, manifestPath);
if (existsSync(manifestFile))
  for (const line of readFileSync(manifestFile, 'utf8').split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length === 3 && fields[0] === 'LOST')
      lost.set(fields[1], fields[2]);
    else if (
      fields.length === 2 &&
      /^([0-9a-f]{64}|directory)$/.test(fields[0])
    )
      recorded.set(fields[1], fields[0]);
  }

const digestOf = (path) => {
  const file = join(root, path);
  if (!existsSync(file)) return undefined;
  if (statSync(file).isDirectory()) return 'directory';
  return createHash('sha256').update(readFileSync(file)).digest('hex');
};
const globExpression = (pattern) =>
  new RegExp(
    `^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`,
  );

const failures = [];
const added = [];
const globs = [];
const lostCited = [];
const evidenceDirectory = join(root, documents);
const evidenceDocuments = existsSync(evidenceDirectory)
  ? readdirSync(evidenceDirectory)
      .filter((name) => name.endsWith('-evidence.md'))
      .sort()
  : [];
for (const name of evidenceDocuments) {
  const text = readFileSync(join(evidenceDirectory, name), 'utf8');
  for (const path of new Set(citations(text))) {
    const where = `${documents}/${name}: ${path}`;
    if (path.includes('*')) {
      globs.push({ where, path });
      continue;
    }
    const present = digestOf(path);
    if (recorded.has(path)) {
      if (present !== undefined && present !== recorded.get(path))
        failures.push(`${where} does not match its recorded digest`);
      else if (present === undefined && values.strict)
        failures.push(`${where} is recorded but absent from this checkout`);
    } else if (lost.has(path)) {
      lostCited.push({ where, replacement: lost.get(path) });
    } else if (present !== undefined && values.record) {
      recorded.set(path, present);
      added.push(path);
    } else if (present !== undefined) {
      failures.push(`${where} is present but not recorded; run with --record`);
    } else {
      failures.push(`${where} does not exist and is not recorded`);
    }
  }
}

// Lost artifacts and globs last, so they see every path any document recorded.
for (const { where, replacement } of lostCited)
  if (!recorded.has(replacement))
    failures.push(
      `${where} is declared lost, but its recapture ${replacement} is not recorded`,
    );
for (const { where, path } of globs) {
  const expression = globExpression(path);
  const directory = join(root, dirname(path));
  if (values.record && existsSync(directory))
    for (const name of readdirSync(directory)) {
      const candidate = `${dirname(path)}/${name}`;
      if (expression.test(candidate) && !recorded.has(candidate)) {
        recorded.set(candidate, digestOf(candidate));
        added.push(candidate);
      }
    }
  if (
    ![...recorded.keys(), ...lost.keys()].some((known) =>
      expression.test(known),
    )
  )
    failures.push(`${where} matches no recorded artifact`);
}

if (added.length > 0) {
  const lines = [
    ...[...lost].map(([path, replacement]) => `LOST  ${path}  ${replacement}`),
    ...[...recorded].map(([path, value]) => `${value}  ${path}`),
  ];
  mkdirSync(dirname(manifestFile), { recursive: true });
  writeFileSync(manifestFile, `${lines.join('\n')}\n`);
  console.log(`recorded ${added.length} artifact(s) in ${manifestPath}`);
}
if (failures.length > 0) {
  console.error(failures.map((failure) => `- ${failure}`).join('\n'));
  process.exit(1);
}
console.log(`evidence check passed (${evidenceDocuments.length} documents)`);
