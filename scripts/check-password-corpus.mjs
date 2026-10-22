import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const source = readFileSync(process.argv[2] ?? '.local/common-passwords.txt');
const sourceHash = createHash('sha256').update(source).digest('hex');
if (
  sourceHash !==
  '424a3e03a17df0a2bc2b3ca749d81b04e79d59cb7aeec8876a5a3f308d0caf51'
)
  throw new Error('Password source integrity mismatch');
const lines = source
  .toString('utf8')
  .split('\n')
  .map((line) => line.replace(/\r$/, ''));
const matching = lines.filter(
  (password) =>
    [...password].length >= 15 &&
    [...password].length <= 128 &&
    Buffer.byteLength(password) <= 512,
);
const selected = [
  ...new Set([...lines.slice(0, 10000), ...matching, 'password123456789']),
];
const hashes = [
  ...new Set(
    selected.map((password) =>
      createHash('sha256').update(password).digest('hex'),
    ),
  ),
];
const expected = hashes.join('\n') + '\n';
const actual = readFileSync('apps/api/data/compromised-sha256.txt', 'utf8');
if (
  expected !== actual ||
  hashes.length !== 20906 ||
  new Set(matching).size !== 10908
)
  throw new Error('Local password corpus does not match the pinned selection');
console.log(
  JSON.stringify({
    status: 'verified',
    sourceSha256: sourceHash,
    corpusSha256: createHash('sha256').update(actual).digest('hex'),
    hashes: hashes.length,
    lengthMatchingUnique: new Set(matching).size,
  }),
);
