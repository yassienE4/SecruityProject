// Synthetic key-custody fixture for the encrypted-runtime rehearsal.
//
// This exercises the *procedure* for a separately stored, protected recovery
// copy of the runtime keyring: write -> protect -> restore -> verify that an
// existing TOTP seed is still readable. It deliberately produces a synthetic
// copy under the caller's directory and never touches a real custodian.
//
// It is NOT independent human custody. There is no second person, no offline
// medium, no notarised handover and no separation of duties here. See
// docs/security/encrypted-runtime-evidence.md ("Open findings / not claimed").
//
// Usage:
//   node infra/encrypted/key-custody-fixture.mjs <workdir>
//
// Exit code 0 means every fixture step matched. Any mismatch exits non-zero.
'use strict';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  KeyRegistryError,
  loadKeyring,
  parseKeyring,
} from '../../apps/api/dist/keyring.js';

const workdir = resolve(process.argv[2] ?? '.local/key-custody-fixture');
const live = join(workdir, 'live');
const recovery = join(workdir, 'recovery');
const record = [];
const results = [];

function step(name, expected, run) {
  let actual;
  try {
    actual = run();
  } catch (error) {
    actual =
      error instanceof KeyRegistryError ? `refused/${error.name}` : 'threw';
  }
  const ok = String(actual) === String(expected);
  record.push({ name, expected: String(expected), actual: String(actual), ok });
  results.push(ok);
}

const SYNTHETIC_TOTP_V1 = '1'.repeat(64);
const SYNTHETIC_TOTP_V2 = '2'.repeat(64);
const SYNTHETIC_SESSION = '3'.repeat(64);
const SYNTHETIC_MAIL = '4'.repeat(64);
const SYNTHETIC_BACKUP = '5'.repeat(64);
const SYNTHETIC_AUDIT = '6'.repeat(64);

const keyringV1 = {
  formatVersion: 1,
  keys: [
    {
      purpose: 'totp',
      version: 1,
      id: 'totp-synthetic-v1',
      material: SYNTHETIC_TOTP_V1,
    },
    {
      purpose: 'session',
      version: 1,
      id: 'session-synthetic-v1',
      material: SYNTHETIC_SESSION,
    },
    {
      purpose: 'mail',
      version: 1,
      id: 'mail-synthetic-v1',
      material: SYNTHETIC_MAIL,
    },
    {
      purpose: 'backup',
      version: 1,
      id: 'backup-synthetic-v1',
      material: SYNTHETIC_BACKUP,
    },
    {
      purpose: 'audit-checkpoint',
      version: 1,
      id: 'audit-synthetic-v1',
      material: SYNTHETIC_AUDIT,
    },
  ],
};

rmSync(workdir, { recursive: true, force: true });
mkdirSync(live, { recursive: true, mode: 0o700 });
mkdirSync(recovery, { recursive: true, mode: 0o700 });

const livePath = join(live, 'keyring.json');
const recoveryPath = join(recovery, 'keyring-recovery-copy.json');

// 1. Owner-only live keyring, readable by the runtime identity only.
writeFileSync(livePath, JSON.stringify(keyringV1, null, 2), { mode: 0o600 });
chmodSync(livePath, 0o600);
step('live-keyring-owner-only', '600', () =>
  (statSync(livePath).mode & 0o777).toString(8),
);

// 2. A group/world-readable keyring is refused, so the fixture cannot silently
//    "work" with an unprotected copy.
step('world-readable-refused', 'refused', () => {
  const loose = livePath;
  // `mode` on an existing file is ignored, so widen it explicitly.
  chmodSync(loose, 0o644);
  try {
    loadKeyring(loose);
    return 'accepted';
  } catch (error) {
    if (error instanceof KeyRegistryError) return 'refused';
    throw error;
  } finally {
    chmodSync(loose, 0o600);
  }
});

const registry = loadKeyring(livePath);
step('live-keys-described', '5', () => registry.describe().length);
step('live-material-not-serialised', 'absent', () =>
  JSON.stringify(registry).includes(SYNTHETIC_TOTP_V1) ? 'present' : 'absent',
);

// 3. Protect and store the recovery copy. Real custody would put this on a
//    separately held offline medium under a second custodian; here it is a file
//    in a second directory under the same single operator.
const recoveryCopy = JSON.parse(readFileSync(livePath, 'utf8'));
writeFileSync(recoveryPath, JSON.stringify(recoveryCopy, null, 2), {
  mode: 0o600,
});
chmodSync(recoveryPath, 0o600);
step('recovery-copy-owner-only', '600', () =>
  (statSync(recoveryPath).mode & 0o777).toString(8),
);
step(
  'recovery-copy-reads-same-keys',
  '5',
  () => loadKeyring(recoveryPath).describe().length,
);

// 4. Rotation: v2 becomes active, v1 is retained so existing seeds stay
//    readable. The recovery copy still holds v1.
const rotated = {
  formatVersion: 1,
  keys: [
    ...keyringV1.keys,
    {
      purpose: 'totp',
      version: 2,
      id: 'totp-synthetic-v2',
      material: SYNTHETIC_TOTP_V2,
    },
  ],
};
writeFileSync(livePath, JSON.stringify(rotated, null, 2), { mode: 0o600 });
chmodSync(livePath, 0o600);
step(
  'rotation-makes-v2-active',
  'totp-synthetic-v2',
  () => loadKeyring(livePath).active('totp').id,
);
step(
  'rotation-keeps-v1-readable',
  'totp-synthetic-v1',
  () => loadKeyring(livePath).byVersion('totp', 1).id,
);

// 5. Recovery: simulate losing the live keyring entirely, then restoring from
//    the protected copy. Only v1 keys return, which is exactly what an offline
//    copy taken before rotation should provide — and it proves the copy is not
//    silently regenerated from the database.
rmSync(livePath);
step('live-keyring-lost', 'absent', () => {
  try {
    statSync(livePath);
    return 'present';
  } catch {
    return 'absent';
  }
});
writeFileSync(livePath, readFileSync(recoveryPath), { mode: 0o600 });
chmodSync(livePath, 0o600);
const restored = loadKeyring(livePath);
step('restored-copy-key-count', '5', () => restored.describe().length);
step(
  'restored-copy-has-v1-only',
  'totp-synthetic-v1',
  () => restored.active('totp').id,
);
step('restored-copy-lacks-v2', 'refused', () => {
  try {
    restored.byVersion('totp', 2);
    return 'accepted';
  } catch (error) {
    if (error instanceof KeyRegistryError) return 'refused';
    throw error;
  }
});

// 6. A recovery copy that is missing a purpose must be refused rather than
//    silently treated as complete.
step('incomplete-copy-refused', 'refused', () => {
  try {
    parseKeyring({ formatVersion: 1, keys: [] });
    return 'accepted';
  } catch (error) {
    if (error instanceof KeyRegistryError) return 'refused';
    throw error;
  }
});

const failed = record.filter((entry) => !entry.ok);
for (const entry of record)
  process.stdout.write(
    `${entry.ok ? 'PASS' : 'FAIL'}  ${entry.name.padEnd(30)} expected=${entry.expected} actual=${entry.actual}\n`,
  );
process.stdout.write(
  `\n${record.length - failed.length}/${record.length} custody-fixture steps passed\n`,
);

// The fixture never prints material; it deletes the synthetic copies it made so
// a committed checkout cannot carry a "recovery key" file.
rmSync(workdir, { recursive: true, force: true });
process.stdout.write('fixture workspace removed\n');
if (failed.length) process.exitCode = 1;
