import 'reflect-metadata';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { createApplication } from '../../src/create-app';
import { createQueueWorker } from '../../src/queue';
import { readEnvironment, assertStartupStorage } from '../../src/environment';
import { StorageGuardError } from '../../src/encrypted-storage';
import {
  decryptSeed,
  decryptSeedWith,
  encryptSeed,
} from '../../src/mfa-crypto';
import { loadKeyring, readKeyring, resetKeyringCache } from '../../src/keyring';

type FixtureKey = {
  purpose: 'totp' | 'session' | 'mail' | 'backup' | 'audit-checkpoint';
  version: number;
  id: string;
  material: string;
};

function keyring(materialCount: number): {
  formatVersion: 1;
  keys: FixtureKey[];
} {
  const keys = [
    ['totp', 'totp-integration-v1'],
    ['session', 'session-integration-v1'],
    ['mail', 'mail-integration-v1'],
    ['backup', 'backup-integration-v1'],
    ['audit-checkpoint', 'audit-integration-v1'],
  ] as const;
  return {
    formatVersion: 1,
    keys: keys.map(([purpose, id], index) => ({
      purpose,
      version: 1,
      id,
      material: (index + materialCount)
        .toString(16)
        .padStart(2, '0')
        .repeat(32),
    })),
  };
}

describe('encrypted runtime startup and key registry against real PostgreSQL', () => {
  let admin: Pool;
  const temporary: string[] = [];

  beforeAll(() => {
    const environment = readEnvironment();
    if (process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1')
      throw new Error('Disposable environment required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
  });
  afterEach(() => {
    for (const path of temporary.splice(0)) {
      resetKeyringCache();
      rmSync(path, { recursive: true, force: true });
    }
  });
  afterAll(async () => {
    await admin?.end();
  });

  function savedEnvironment() {
    return { ...process.env };
  }
  function restore(environment: NodeJS.ProcessEnv) {
    process.env = environment;
    resetKeyringCache();
  }

  it('the disposable test fixture runs on the labelled synthetic exception', async () => {
    const runtime = await createApplication();
    try {
      expect(runtime.storage).toEqual({ mode: 'local-plaintext-exception' });
    } finally {
      await runtime.close();
    }
  });

  it('refuses API and worker startup in verify mode without a proven mount', async () => {
    const environment = savedEnvironment();
    const absent = join(tmpdir(), `aegis-absent-mount-${process.pid}`);
    try {
      delete process.env.AEGIS_DISPOSABLE_TEST_DATABASE;
      process.env.AEGIS_STORAGE_GUARD = 'verify';

      // 1. Verify mode with no data root is refused by configuration validation
      //    before any pool, session store or Nest container is constructed.
      delete process.env.AEGIS_DATA_ROOT;
      await expect(createApplication()).rejects.toThrow(/AEGIS_DATA_ROOT/);
      await expect(createQueueWorker()).rejects.toThrow(/AEGIS_DATA_ROOT/);

      // 2. A configured but absent root is refused by the guard with a coded
      //    503, and no fallback directory is created for it.
      process.env.AEGIS_DATA_ROOT = absent;
      const apiFailure = await createApplication().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(apiFailure).toBeInstanceOf(StorageGuardError);
      expect((apiFailure as StorageGuardError).status).toBe(503);
      const workerFailure = await createQueueWorker().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(workerFailure).toBeInstanceOf(StorageGuardError);
      expect(existsSync(absent)).toBe(false);
    } finally {
      restore(environment);
    }
  });

  it('refuses an existing writable plaintext directory as the data root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aegis-integration-root-'));
    temporary.push(root);
    const environment = savedEnvironment();
    try {
      delete process.env.AEGIS_DISPOSABLE_TEST_DATABASE;
      process.env.AEGIS_STORAGE_GUARD = 'verify';
      process.env.AEGIS_DATA_ROOT = root;
      // The path exists and is writable but is not a LUKS2 mount. This host
      // cannot see Linux mount metadata at all, so the guard refuses; on Linux
      // it refuses with the specific missing-mapping reason instead.
      const failure = await Promise.resolve()
        .then(() => assertStartupStorage())
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(StorageGuardError);
      expect([
        'unsupported-platform',
        'not-device-mapper',
        'not-a-mount-point',
      ]).toContain((failure as StorageGuardError).reason);
      expect(readdirSync(root)).toEqual([]);
    } finally {
      restore(environment);
    }
  });

  it('persists only a key ID and version with each TOTP seed, never material', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'aegis-integration-keys-'));
    temporary.push(directory);
    const path = join(directory, 'keyring.json');
    writeFileSync(path, JSON.stringify(keyring(1)), { mode: 0o600 });
    chmodSync(path, 0o600);
    const saved = savedEnvironment();
    try {
      process.env.AEGIS_KEYRING_FILE = path;
      resetKeyringCache();
      const registry = readKeyring();
      const userId = '33333333-3333-4333-8333-333333333333';
      const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
      const sealed = encryptSeed(userId, secret, registry);
      expect(sealed).toMatchObject({
        keyVersion: 1,
        keyId: 'totp-integration-v1',
      });
      expect(decryptSeedWith(registry, userId, sealed.encrypted, 1)).toBe(
        secret,
      );

      // Round-trip through the real database exactly as the service would. A
      // dedicated client keeps every statement in one transaction.
      const person = '44444444-4444-4444-8444-444444444444';
      const challenge = '55555555-5555-4555-8555-555555555555';
      const client = await admin.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          'INSERT INTO person (id, display_name) VALUES ($1, $2)',
          [person, 'Synthetic Key Probe'],
        );
        await client.query(
          `INSERT INTO user_account (id, person_id, email_canonical, status, auth_version)
           VALUES ($1, $2, $3, 'ACTIVE', 1)`,
          [userId, person, `key-${userId}@example.invalid`],
        );
        await client.query(
          `INSERT INTO mfa_challenge (id, user_id, auth_version, purpose, expires_at, consumed_at, last_activity_at, authenticated_until)
           VALUES ($1, $2, 1, 'MFA_CHALLENGE', clock_timestamp() + interval '10 minutes', clock_timestamp(), clock_timestamp(), clock_timestamp() + interval '1 hour')`,
          [challenge, userId],
        );
        await client.query(
          `INSERT INTO totp_factor (user_id, encrypted_seed, key_version, key_id, enrollment_challenge_id, verified_at)
           VALUES ($1, $2, $3, $4, $5, clock_timestamp())`,
          [
            userId,
            sealed.encrypted,
            sealed.keyVersion,
            sealed.keyId,
            challenge,
          ],
        );
        const stored = (
          await client.query(
            'SELECT encrypted_seed, key_version, key_id FROM totp_factor WHERE user_id = $1',
            [userId],
          )
        ).rows[0];
        expect(stored.key_id).toBe('totp-integration-v1');
        expect(stored.key_version).toBe(1);
        // The database holds ciphertext, never the seed or the key.
        expect(stored.encrypted_seed).not.toContain(secret);
        expect(stored.encrypted_seed).not.toContain(
          keyring(1).keys[0]!.material,
        );
        expect(
          decryptSeed(userId, stored.encrypted_seed, stored.key_version),
        ).toBe(secret);

        // The schema refuses a key ID that is not an operator label.
        await client.query('SAVEPOINT key_id_shape');
        await expect(
          client.query(
            'UPDATE totp_factor SET key_id = $1 WHERE user_id = $2',
            ['Not A Label!', userId],
          ),
        ).rejects.toThrow();
        await client.query('ROLLBACK TO SAVEPOINT key_id_shape');

        // Rotation is recorded in the row, and an unknown version fails closed.
        await client.query(
          'UPDATE totp_factor SET key_version = 2, key_id = $1 WHERE user_id = $2',
          ['totp-integration-v2', userId],
        );
        const rotated = (
          await client.query(
            'SELECT key_version, key_id FROM totp_factor WHERE user_id = $1',
            [userId],
          )
        ).rows[0];
        expect(rotated).toEqual({
          key_version: 2,
          key_id: 'totp-integration-v2',
        });
        expect(() => decryptSeed(userId, stored.encrypted_seed, 2)).toThrow();
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    } finally {
      restore(saved);
    }
  });

  it('reads a rotated keyring from disk without a restart', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'aegis-integration-rotate-'));
    temporary.push(directory);
    const path = join(directory, 'keyring.json');
    const saved = savedEnvironment();
    try {
      writeFileSync(path, JSON.stringify(keyring(1)), { mode: 0o600 });
      chmodSync(path, 0o600);
      process.env.AEGIS_KEYRING_FILE = path;
      resetKeyringCache();
      const first = loadKeyring(path);
      expect(first.active('totp').version).toBe(1);

      const rotated = keyring(1);
      rotated.keys.push({
        purpose: 'totp',
        version: 2,
        id: 'totp-integration-v2',
        material: '77'.repeat(32),
      });
      // Rewritten in place, exactly as the rotation procedure's cleanup step
      // removes a retired version. The cache keys on the file's content digest,
      // not on mtime/size, so no removal is needed to observe the change.
      writeFileSync(path, JSON.stringify(rotated), { mode: 0o600 });
      chmodSync(path, 0o600);
      const second = loadKeyring(path);
      expect(second.active('totp')).toMatchObject({
        version: 2,
        id: 'totp-integration-v2',
      });
      expect(second.byVersion('totp', 1).id).toBe('totp-integration-v1');
    } finally {
      restore(saved);
    }
  });

  it('keeps runtime key material out of database tables entirely', async () => {
    // No application table may hold key material: the registry is external.
    const columns = await admin.query<{
      table_name: string;
      column_name: string;
    }>(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public'
         AND (column_name ILIKE '%key%' OR column_name ILIKE '%secret%')
       ORDER BY table_name, column_name`,
    );
    const found = columns.rows.map(
      (row) => `${row.table_name}.${row.column_name}`,
    );
    expect(found).toContain('totp_factor.key_id');
    expect(found).toContain('totp_factor.key_version');
    // No table stores raw key material for the runtime purposes.
    const forbidden = found.filter((column) =>
      /material|passphrase|private_key|signing_secret/i.test(column),
    );
    expect(forbidden).toEqual([]);
    const samples = await admin.query(
      `SELECT key_id, encrypted_seed FROM totp_factor`,
    );
    for (const row of samples.rows) {
      expect(row.key_id).toMatch(/^[a-z0-9][a-z0-9._-]{0,63}$/);
      expect(row.encrypted_seed).not.toMatch(/^[a-f0-9]{64}$/);
    }
  });
});
