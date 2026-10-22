import { randomUUID } from 'node:crypto';
import { generateSync } from 'otplib';
import { acceptedStep, decryptSeed, encryptSeed } from '../../src/mfa-crypto';

describe('TOTP cryptographic boundary', () => {
  const originalEnvironment = { ...process.env };
  beforeAll(() => {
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
      TOTP_KEY: 'b'.repeat(64),
      MAIL_KEY: 'c'.repeat(64),
    });
  });
  afterAll(() => {
    process.env = originalEnvironment;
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
    expect(first).not.toBe(second);
    expect(Buffer.from(first, 'base64').subarray(0, 12)).not.toEqual(
      Buffer.from(second, 'base64').subarray(0, 12),
    );
    expect(decryptSeed(userId, first, 1)).toBe(secret);
    expect(() => decryptSeed(randomUUID(), first, 1)).toThrow();
    expect(() => decryptSeed(userId, first, 2)).toThrow();
    const changed = Buffer.from(first, 'base64');
    changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
    expect(() => decryptSeed(userId, changed.toString('base64'), 1)).toThrow();
  });
});
