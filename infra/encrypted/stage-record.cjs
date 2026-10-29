// Append-only JSONL stage recorder used by stages.sh inside the disposable
// container. It takes only stage names, verdict words and short sanitized
// details: no paths, passphrases, keys or row contents beyond fixed probes.
// It never exits non-zero, so a mismatch cannot skip the cleanup stage; the
// summariser at the end turns any mismatch into a failing exit code.
'use strict';
const { appendFileSync } = require('node:fs');

const [path, stage, expected, actual, detail = ''] = process.argv.slice(2);
const entry = {
  stage,
  expected,
  actual,
  ok: expected === actual,
  detail: String(detail).slice(0, 240),
};
appendFileSync(path, `${JSON.stringify(entry)}\n`);
if (!entry.ok)
  process.stderr.write(
    `stage-mismatch ${stage}: expected ${expected} got ${actual}\n`,
  );
