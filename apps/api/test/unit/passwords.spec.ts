import { hash, verify, argon2id } from 'argon2';
import {
  hashPassword,
  maxQueuedHashes,
  passwordAllowed,
  passwordParameters,
  verifyAndUpgradePassword,
} from '../../src/passwords';

describe('local password policy and bounded Argon2id', () => {
  it('accepts long Unicode and spaces without composition or silent normalization', () => {
    expect(passwordAllowed('桜'.repeat(64))).toBe(true);
    expect(passwordAllowed('a'.repeat(128))).toBe(true);
    expect(passwordAllowed('a'.repeat(129))).toBe(false);
    expect(passwordAllowed('a'.repeat(14))).toBe(false);
    expect(passwordAllowed('a quiet original phrase 571')).toBe(true);
    expect(passwordAllowed('university-demo-stronger')).toBe(false);
    expect(passwordAllowed('password123456789')).toBe(false);
  });

  it('queues hashing beyond two operations instead of refusing it, up to a bound', async () => {
    // Two run, the bounded queue waits, and only the one beyond it is refused.
    const outcomes = await Promise.all(
      Array.from({ length: 2 + maxQueuedHashes + 1 }, (_, index) =>
        hashPassword(`synthetic phrase number ${index}`),
      ),
    );
    expect(outcomes.slice(0, -1).every(Boolean)).toBe(true);
    expect(outcomes.at(-1)).toBeUndefined();
    expect(await verify(outcomes[2]!, 'synthetic phrase number 2')).toBe(true);
    // Every slot came back.
    expect(await hashPassword('synthetic phrase afterwards')).toBeDefined();
  }, 30000);

  it('verifies exactly and upgrades old parameters without changing a correct password', async () => {
    const password = 'é long synthetic phrase 123';
    const old = await hash(password, {
      type: argon2id,
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
    });
    expect(
      await verifyAndUpgradePassword(old, password.normalize('NFD')),
    ).toEqual({ valid: false });
    const result = await verifyAndUpgradePassword(old, password);
    expect(result.valid).toBe(true);
    expect(result.upgradedHash).toMatch(/^\$argon2id\$v=19\$/);
    expect(result.upgradedHash?.split('$')[3]?.split(',').sort()).toEqual([
      'm=65536',
      'p=1',
      't=3',
    ]);
    expect(await verify(result.upgradedHash!, password)).toBe(true);
    const current = await hash(password, passwordParameters);
    expect(await verifyAndUpgradePassword(current, password)).toEqual({
      valid: true,
      upgradedHash: undefined,
    });
  });
});
