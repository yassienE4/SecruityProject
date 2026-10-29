// Prints the sanitized stage summary and fails when any stage mismatched.
'use strict';
const { readFileSync } = require('node:fs');

const path = process.argv[2];
const stages = readFileSync(path, 'utf8')
  .split('\n')
  .filter((line) => line.trim())
  .map((line) => JSON.parse(line));
const failed = stages.filter((stage) => !stage.ok);
for (const stage of stages)
  process.stdout.write(
    `${stage.ok ? 'PASS' : 'FAIL'}  ${stage.stage.padEnd(28)} expected=${stage.expected} actual=${stage.actual}${stage.detail ? ` (${stage.detail})` : ''}\n`,
  );
process.stdout.write(
  `\n${stages.length - failed.length}/${stages.length} stages passed\n`,
);
if (failed.length) process.exitCode = 1;
