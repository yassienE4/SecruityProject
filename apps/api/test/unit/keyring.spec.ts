import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import pino from 'pino';
import {
  KeyRegistryError,
  fingerprint,
  loadKeyring,
  parseKeyring,
  readKeyring,
  resetKeyringCache,
  type KeyringInput,
} from '../../src/keyring';
import {
  decryptSeed,
  decryptSeedWith,
  encryptSeed,
} from '../../src/mfa-crypto';

const material = (seed: number) =>
  seed.toString(16).padStart(2, '0').repeat(32);

const requiredKeys = (
  overrides: Partial<KeyringInput['keys'][number]>[] = [],
): KeyringInput => {
  const base: KeyringInput['keys'] = [
    { purpose: 'totp', version: 1, id: 'totp-a', material: material(1) },
    { purpose: 'session', version: 1, id: 'session-a', material: material(2) },
    { purpose: 'mail', version: 1, id: 'mail-a', material: material(3) },
    { purpose: 'backup', version: 1, id: 'backup-a', material: material(4) },
    {
      purpose: 'audit-checkpoint',
      version: 1,
      id: 'audit-a',
      material: material(5),
    },
  ];
  return {
    formatVersion: 1,
    keys: base.map((key, index) => ({ ...key, ...(overrides[index] ?? {}) })),
  };
};

function keyringPath(directory: string, name = 'keyring.json') {
  return join(directory, name);
}

function writeKeyring(path: string, input: unknown) {
  writeFileSync(path, JSON.stringify(input), { mode: 0o600 });
  chmodSync(path, 0o600);
}

describe('versioned runtime key registry', () => {
  const originalEnvironment = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnvironment };
  });

  it('accepts separated purposes with distinct key IDs', () => {
    const parsed = parseKeyring(requiredKeys());
    expect(
      parsed
        .describe()
        .map(({ purpose, version, id }) => [purpose, version, id]),
    ).toEqual([
      ['totp', 1, 'totp-a'],
      ['session', 1, 'session-a'],
      ['mail', 1, 'mail-a'],
      ['backup', 1, 'backup-a'],
      ['audit-checkpoint', 1, 'audit-a'],
    ]);
  });

  const refusals: Array<[string, unknown, RegExp]> = [
    [
      'a duplicated key ID',
      {
        formatVersion: 1,
        keys: [
          { purpose: 'totp', version: 1, id: 'same', material: material(1) },
          { purpose: 'mail', version: 1, id: 'same', material: material(2) },
        ],
      },
      /key ID/i,
    ],
    [
      'a duplicated purpose and version',
      {
        formatVersion: 1,
        keys: [
          { purpose: 'totp', version: 1, id: 'a', material: material(1) },
          { purpose: 'totp', version: 1, id: 'b', material: material(2) },
        ],
      },
      /version/i,
    ],
    [
      'an unknown purpose',
      {
        formatVersion: 1,
        keys: [
          { purpose: 'analytics', version: 1, id: 'a', material: material(1) },
        ],
      },
      /purpose/i,
    ],
    [
      'short material',
      {
        formatVersion: 1,
        keys: [{ purpose: 'totp', version: 1, id: 'a', material: 'abcd' }],
      },
      /material/i,
    ],
    [
      'a version of zero',
      {
        formatVersion: 1,
        keys: [{ purpose: 'totp', version: 0, id: 'a', material: material(1) }],
      },
      /version/i,
    ],
    [
      'unknown key fields that could hide extra copies',
      {
        formatVersion: 1,
        keys: [
          {
            purpose: 'totp',
            version: 1,
            id: 'a',
            material: material(1),
            exported: true,
          },
        ],
      },
      /unexpected/i,
    ],
    ['an empty key set', { formatVersion: 1, keys: [] }, /keys/i],
    [
      'an unsupported format version',
      { formatVersion: 2, keys: requiredKeys().keys },
      /format/i,
    ],
    [
      'material that is not lowercase hex',
      {
        formatVersion: 1,
        keys: [
          { purpose: 'totp', version: 1, id: 'a', material: 'A'.repeat(64) },
        ],
      },
      /material/i,
    ],
  ];

  it.each(refusals)('refuses %s', (_label, input, message) => {
    expect(() => parseKeyring(input)).toThrow(KeyRegistryError);
    expect(() => parseKeyring(input)).toThrow(message);
  });

  it('refuses a keyring that reuses one secret across purposes', () => {
    expect(() =>
      parseKeyring({
        formatVersion: 1,
        keys: [
          { purpose: 'totp', version: 1, id: 'a', material: material(1) },
          { purpose: 'session', version: 1, id: 'b', material: material(1) },
        ],
      }),
    ).toThrow(/distinct/i);
  });

  it('identifies keys by fingerprint and keeps material out of logs and JSON', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'aegis-keyring-log-'));
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(String(chunk));
        callback();
      },
    });
    try {
      const path = keyringPath(directory);
      writeKeyring(path, requiredKeys());
      const registry = loadKeyring(path);
      const totp = registry.byVersion('totp', 1);
      expect(fingerprint(totp)).toMatch(/^[a-f0-9]{16}$/);
      expect(fingerprint(totp)).toBe(fingerprint(totp));
      expect(fingerprint(totp)).not.toBe(
        fingerprint(registry.byVersion('mail', 1)),
      );
      expect(JSON.stringify(registry)).not.toContain(material(1));
      expect(JSON.stringify(registry.describe())).not.toContain(material(1));

      const probe = pino({ level: 'info' }, stream);
      for (const entry of registry.describe()) probe.info(entry, 'key.loaded');
      const printed = lines.join('');
      for (const seed of [1, 2, 3, 4, 5])
        expect(printed).not.toContain(material(seed));
      expect(printed).toContain('key.loaded');
      expect(readFileSync(path, 'utf8')).not.toContain('fingerprint');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('selects the highest version as active and keeps older versions readable', () => {
    const registry = parseKeyring({
      formatVersion: 1,
      keys: [
        { purpose: 'totp', version: 1, id: 'totp-a', material: material(1) },
        { purpose: 'totp', version: 3, id: 'totp-c', material: material(6) },
        { purpose: 'totp', version: 2, id: 'totp-b', material: material(7) },
      ],
    });
    expect(registry.active('totp')).toMatchObject({ version: 3, id: 'totp-c' });
    expect(registry.byVersion('totp', 1).id).toBe('totp-a');
    expect(registry.byVersion('totp', 2).id).toBe('totp-b');
    expect(() => registry.byVersion('totp', 4)).toThrow(KeyRegistryError);
    expect(() => registry.active('backup')).toThrow(KeyRegistryError);
  });

  it('fails closed for a missing, unreadable or group-readable keyring file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'aegis-keyring-file-'));
    try {
      expect(() => loadKeyring(keyringPath(directory, 'absent.json'))).toThrow(
        KeyRegistryError,
      );
      writeFileSync(
        keyringPath(directory, 'broken.json'),
        '{"formatVersion":1',
        {
          mode: 0o600,
        },
      );
      expect(() => loadKeyring(keyringPath(directory, 'broken.json'))).toThrow(
        KeyRegistryError,
      );
      const readable = keyringPath(directory, 'world.json');
      writeFileSync(readable, JSON.stringify(requiredKeys()));
      chmodSync(readable, 0o644);
      expect(() => loadKeyring(readable)).toThrow(/other users/i);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('requires a keyring or an explicitly labelled local fallback, never a database table', () => {
    const directory = mkdtempSync(join(tmpdir(), 'aegis-keyring-fallback-'));
    try {
      const saved = { ...process.env };
      delete process.env.AEGIS_KEYRING_FILE;
      process.env.TOTP_KEY = material(1);
      process.env.MAIL_KEY = material(2);
      process.env.SESSION_SECRET = 'a'.repeat(96);
      const fallback = readKeyring();
      expect(fallback.source).toBe('environment');
      expect(fallback.active('totp')).toMatchObject({
        version: 1,
        id: 'totp-env-v1',
      });
      expect(fallback.describe().map((entry) => entry.purpose)).toEqual([
        'totp',
        'session',
        'mail',
        // SRS M07-02 / M04-02: derived from the TOTP key when absent.
        'record',
        'signing',
      ]);
      expect(() => fallback.active('backup')).toThrow(/no key/i);

      process.env = { ...saved };
      process.env.AEGIS_KEYRING_FILE = keyringPath(directory);
      writeKeyring(process.env.AEGIS_KEYRING_FILE, requiredKeys());
      expect(readKeyring().source).toBe('file');
      expect(readKeyring().describe()).toHaveLength(5);
    } finally {
      process.env = { ...originalEnvironment };
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reads rotated keys without restarting and keeps seeded TOTP ciphertext readable', () => {
    const directory = mkdtempSync(join(tmpdir(), 'aegis-keyring-rotate-'));
    const path = keyringPath(directory);
    const userId = '11111111-1111-4111-8111-111111111111';
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    try {
      process.env.AEGIS_KEYRING_FILE = path;
      writeKeyring(path, requiredKeys());
      const before = encryptSeed(userId, secret);
      expect(before.keyVersion).toBe(1);
      expect(before.keyId).toBe('totp-a');
      expect(decryptSeed(userId, before.encrypted, before.keyVersion)).toBe(
        secret,
      );

      writeKeyring(path, {
        formatVersion: 1,
        keys: [
          { purpose: 'totp', version: 1, id: 'totp-a', material: material(1) },
          { purpose: 'totp', version: 2, id: 'totp-b', material: material(8) },
          {
            purpose: 'session',
            version: 1,
            id: 'session-a',
            material: material(2),
          },
          { purpose: 'mail', version: 1, id: 'mail-a', material: material(3) },
          {
            purpose: 'backup',
            version: 1,
            id: 'backup-a',
            material: material(4),
          },
          {
            purpose: 'audit-checkpoint',
            version: 1,
            id: 'audit-a',
            material: material(5),
          },
        ],
      });
      const after = encryptSeed(userId, secret);
      expect(after.keyVersion).toBe(2);
      expect(after.keyId).toBe('totp-b');
      expect(after.encrypted).not.toBe(before.encrypted);
      // Existing factors stay readable after rotation.
      expect(decryptSeed(userId, before.encrypted, 1)).toBe(secret);
      expect(decryptSeed(userId, after.encrypted, 2)).toBe(secret);
      expect(() => decryptSeed(userId, after.encrypted, 1)).toThrow();
      expect(() => decryptSeed(userId, before.encrypted, 9)).toThrow(
        KeyRegistryError,
      );

      // A restored fixture keyring (the documented recovery copy) still reads
      // the pre-rotation ciphertext.
      writeKeyring(path, requiredKeys());
      expect(decryptSeed(userId, before.encrypted, 1)).toBe(secret);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('serves an unchanged keyring file from the parsed cache', () => {
    const directory = mkdtempSync(join(tmpdir(), 'aegis-keyring-cache-'));
    const path = keyringPath(directory);
    try {
      writeKeyring(path, requiredKeys());
      const first = loadKeyring(path);
      // Identity, not equality: the second load must not have re-parsed the
      // file. If the digest check ever disabled the cache, this fails.
      expect(loadKeyring(path)).toBe(first);
      expect(loadKeyring(path).active('totp')).toBe(first.active('totp'));
    } finally {
      resetKeyringCache();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('observes an in-place rotation that keeps the byte length and mtime', () => {
    // The documented rotation procedure is append-only, but its cleanup step
    // removes retired versions, and an operator edits the file in place. A
    // cache keyed on `mtimeMs`+`size` cannot see a same-size rewrite inside one
    // mtime tick, so it would keep signing and decrypting with material the
    // operator just deleted — silently, with no error and no log. Restoring the
    // previous mtime makes that window deterministic instead of a race.
    const directory = mkdtempSync(join(tmpdir(), 'aegis-keyring-inplace-'));
    const path = keyringPath(directory);
    try {
      writeKeyring(path, requiredKeys());
      const before = statSync(path);
      const first = loadKeyring(path);
      expect(first.active('totp')).toMatchObject({ version: 1, id: 'totp-a' });
      const firstFingerprint = first.active('totp').fingerprint;

      // Same number of keys, same value lengths: only the active TOTP version,
      // its id (same length) and its material change, so the serialised file
      // has an identical byte count.
      const rotated = requiredKeys([
        { version: 2, id: 'totp-b', material: material(6) },
      ]);
      writeKeyring(path, rotated);
      utimesSync(path, before.atimeMs / 1000, before.mtimeMs / 1000);
      const after = statSync(path);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);

      const reloaded = loadKeyring(path);
      expect(reloaded).not.toBe(first);
      expect(reloaded.active('totp')).toMatchObject({
        version: 2,
        id: 'totp-b',
      });
      expect(reloaded.active('totp').fingerprint).not.toBe(firstFingerprint);
      // The retired version is gone from memory too, not just from the file.
      expect(() => reloaded.byVersion('totp', 1)).toThrow(KeyRegistryError);
    } finally {
      resetKeyringCache();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('cannot decrypt with a key that exists only under another purpose', () => {
    const directory = mkdtempSync(join(tmpdir(), 'aegis-keyring-purpose-'));
    const path = keyringPath(directory);
    const userId = '22222222-2222-4222-8222-222222222222';
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    try {
      process.env.AEGIS_KEYRING_FILE = path;
      writeKeyring(path, requiredKeys());
      const seed = encryptSeed(userId, secret);
      const registry = readKeyring();
      expect(
        decryptSeedWith(registry, userId, seed.encrypted, seed.keyVersion),
      ).toBe(secret);
      const mailOnly = parseKeyring({
        formatVersion: 1,
        keys: [
          { purpose: 'mail', version: 1, id: 'mail-a', material: material(3) },
        ],
      });
      expect(() =>
        decryptSeedWith(mailOnly, userId, seed.encrypted, seed.keyVersion),
      ).toThrow(KeyRegistryError);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
