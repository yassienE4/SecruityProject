import { hash, verify, needsRehash, argon2id } from 'argon2';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const passwordParameters = {
  type: argon2id,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 1,
} as const;
const corpus = readFileSync(
  resolve(__dirname, '../data/compromised-sha256.txt'),
  'utf8',
);
if (
  createHash('sha256').update(corpus).digest('hex') !==
  'f63aed42b424b11e81f847eeabf90408d1f42c8159c3cb303beed3585fdac2b8'
)
  throw new Error('Local password corpus unavailable');
const compromised = new Set(corpus.trim().split('\n'));
let activeHashes = 0;

export function passwordAllowed(password: string): boolean {
  const length = [...password].length;
  if (length < 15 || length > 128 || Buffer.byteLength(password) > 512)
    return false;
  const folded = password.toLowerCase();
  return (
    !['aegis', 'university', 'example.invalid'].some((word) =>
      folded.includes(word),
    ) && !compromised.has(createHash('sha256').update(password).digest('hex'))
  );
}

export async function hashPassword(
  password: string,
): Promise<string | undefined> {
  if (activeHashes >= 2) return undefined;
  activeHashes++;
  try {
    return await hash(password, passwordParameters);
  } finally {
    activeHashes--;
  }
}

export async function verifyAndUpgradePassword(
  encoded: string,
  password: string,
) {
  if (activeHashes >= 2 || Buffer.byteLength(password) > 512)
    return { valid: false };
  activeHashes++;
  try {
    if (!(await verify(encoded, password))) return { valid: false };
    return {
      valid: true,
      upgradedHash:
        !encoded.startsWith('$argon2id$v=19$') ||
        needsRehash(encoded, passwordParameters)
          ? await hash(password, passwordParameters)
          : undefined,
    };
  } finally {
    activeHashes--;
  }
}
