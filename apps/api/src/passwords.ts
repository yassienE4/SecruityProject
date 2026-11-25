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

/**
 * Argon2id is deliberately expensive, so at most two run at once. A caller that
 * finds both busy waits its turn rather than being told its password is wrong
 * (F17). The queue is bounded, and a full queue or an overlong wait is refused,
 * so a flood costs a fixed amount of memory and time.
 */
const maxActiveHashes = 2;
export const maxQueuedHashes = 32;
const maxQueueWait = 5000;
let activeHashes = 0;
const waiting: (() => void)[] = [];

async function acquireHash(wait = true): Promise<boolean> {
  if (activeHashes < maxActiveHashes) {
    activeHashes++;
    return true;
  }
  if (!wait || waiting.length >= maxQueuedHashes) return false;
  return new Promise((resolve) => {
    const admit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(admit), 1);
      resolve(false);
    }, maxQueueWait);
    waiting.push(admit);
  });
}

function releaseHash() {
  // The slot passes directly to the next caller, so nobody can overtake it.
  const next = waiting.shift();
  if (next) next();
  else activeHashes--;
}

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
  /** `false` inside a transaction: a queue must never be waited out under a lock. */
  { wait = true }: { wait?: boolean } = {},
): Promise<string | undefined> {
  if (!(await acquireHash(wait))) return undefined;
  try {
    return await hash(password, passwordParameters);
  } finally {
    releaseHash();
  }
}

export async function verifyAndUpgradePassword(
  encoded: string,
  password: string,
) {
  if (Buffer.byteLength(password) > 512) return { valid: false };
  // Not a verdict on the password: the caller must not report it as one.
  if (!(await acquireHash())) return { valid: false, busy: true };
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
    releaseHash();
  }
}
