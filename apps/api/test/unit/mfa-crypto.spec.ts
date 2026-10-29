import { randomUUID } from 'node:crypto';
import { generateSync } from 'otplib';
import {
  acceptedStep,
  decryptSeed,
  decryptSeedWith,
  encryptSeed,
} from '../../src/mfa-crypto';
import {
  parseKeyring,
  readKeyring,
  resetKeyringCache,
} from '../../src/keyring';

const totpMaterial = (seed: number) =>
  seed.toString(16).padStart(2, '0').repeat(32);

describe('TOTP cryptographic boundary', () => {
  const originalEnvironment = { ...process.env };
  beforeAll(() => {
    for (const key of Object.keys(process.env))
      if (key.startsWith('AEGIS_KEYRING')) delete process.env[key];
    Object.assign(process.env, {
      APP_MODE: 'local',
      NODE_ENV: 'test',
      API_PORT: '3001',
      APP_ORIGIN: 'http://127.0.0.1:3000',
      DATABASE_URL:
        'postgresql://synthetic:synthetic@127.0.0.1:55433/aegis_local',
      WORKER_DATABASE_URL:
        'postgresql://synthetic:synthetic@127.0.0.1:55433/aegis_local',
      MIGRATION_DATABASE_URL:
        'postgresql://synthetic:synthetic@127.0.0.1:55433/aegis_local',
      SESSION_SECRET: 'a'.repeat(96),
      TOTP_KEY: totpMaterial(11),
      MAIL_KEY: totpMaterial(12),
    });
    resetKeyringCache();
  });
  afterAll(() => {
    process.env = originalEnvironment;
    resetKeyringCache();
  });
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const milliseconds = 1792436400000;

  it('accepts exactly the current and adjacent 30-second steps', () => {
    const step = Math.floor(milliseconds / 30000);
    for (const offset of [-2, -1, 0, 1, 2]) {
      const code = generateSync({ secret, epoch: (step + offset) * 30 });
      expect(acceptedStep(secret, code, milliseconds)).toBe(
        Math.abs(offset) <= 1 ? step + offset : undefined,
      );
    }
    expect(acceptedStep(secret, '12345', milliseconds)).toBeUndefined();
    expect(acceptedStep(secret, '12345a', milliseconds)).toBeUndefined();
  });

  it('matches the six-digit RFC 6238 SHA-1 vector at 59 seconds', () => {
    expect(acceptedStep(secret, '287082', 59000)).toBe(1);
  });

  it('uses distinct nonces and rejects another identity, unknown key versions and tampering', () => {
    const userId = randomUUID();
    const first = encryptSeed(userId, secret);
    const second = encryptSeed(userId, secret);
    expect(first.keyVersion).toBe(1);
    expect(first.keyId).toBe('totp-env-v1');
    expect(first.encrypted).not.toBe(second.encrypted);
    expect(Buffer.from(first.encrypted, 'base64').subarray(0, 12)).not.toEqual(
      Buffer.from(second.encrypted, 'base64').subarray(0, 12),
    );
    expect(decryptSeed(userId, first.encrypted, first.keyVersion)).toBe(secret);
    expect(() => decryptSeed(randomUUID(), first.encrypted, 1)).toThrow();
    expect(() => decryptSeed(userId, first.encrypted, 2)).toThrow();
    const changed = Buffer.from(first.encrypted, 'base64');
    changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
    expect(() => decryptSeed(userId, changed.toString('base64'), 1)).toThrow();
  });

  it('seals with the newest version but still decrypts earlier keyed ciphertext', () => {
    const registry = parseKeyring({
      formatVersion: 1,
      keys: [
        {
          purpose: 'totp',
          version: 1,
          id: 'totp-old',
          material: totpMaterial(21),
        },
        {
          purpose: 'totp',
          version: 2,
          id: 'totp-new',
          material: totpMaterial(22),
        },
      ],
    });
    const userId = randomUUID();
    const current = encryptSeed(userId, secret, registry);
    expect(current.keyVersion).toBe(2);
    expect(current.keyId).toBe('totp-new');
    expect(decryptSeedWith(registry, userId, current.encrypted, 2)).toBe(
      secret,
    );
    const oldKeyOnly = parseKeyring({
      formatVersion: 1,
      keys: [
        {
          purpose: 'totp',
          version: 1,
          id: 'totp-old',
          material: totpMaterial(21),
        },
      ],
    });
    const legacy = encryptSeed(userId, secret, oldKeyOnly);
    expect(decryptSeed(userId, legacy.encrypted, 1, registry)).toBe(secret);
  });

  it('never exposes key material through the resolved registry', () => {
    const registry = readKeyring();
    expect(registry.source).toBe('environment');
    expect(registry.byVersion('totp', 1).material.toString('hex')).toBe(
      totpMaterial(11),
    );
    const serialized = JSON.stringify(registry);
    expect(serialized).not.toContain(totpMaterial(11));
    expect(serialized).not.toContain(totpMaterial(12));
    expect(serialized).not.toContain('material');
  });
});
