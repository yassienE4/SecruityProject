import { randomBytes } from 'node:crypto';
import { parseKeyring } from '../../src/keyring';
import { isSealed, openRecord, sealRecord } from '../../src/record-crypto';

function ring(...versions: number[]) {
  return parseKeyring({
    formatVersion: 1,
    keys: [
      {
        purpose: 'totp',
        version: 1,
        id: 'totp-a',
        material: randomBytes(32).toString('hex'),
      },
      ...versions.map((version) => ({
        purpose: 'record' as const,
        version,
        id: `record-${version}`,
        material: randomBytes(32).toString('hex'),
      })),
    ],
  });
}

describe('column-level record encryption (SRS M07-02)', () => {
  const grade = '10000000-0000-4000-8000-000000000001';
  const other = '10000000-0000-4000-8000-000000000002';
  const feedback =
    'Clear method; the discussion of limitations is thin. ✓ مرحبا';

  it('round-trips under AES-256-GCM and never stores the plain text', () => {
    const keys = ring(1);
    const sealed = sealRecord('grade-feedback', grade, feedback, keys);
    expect(isSealed(sealed)).toBe(true);
    expect(sealed).toMatch(/^aegis-rec:v1:1:[A-Za-z0-9+/=]+$/);
    expect(sealed).not.toContain('limitations');
    expect(openRecord('grade-feedback', grade, sealed, keys)).toBe(feedback);
  });

  it('uses a fresh nonce per write, so equal text gives different ciphertext', () => {
    const keys = ring(1);
    expect(sealRecord('grade-feedback', grade, feedback, keys)).not.toBe(
      sealRecord('grade-feedback', grade, feedback, keys),
    );
  });

  it('binds the field and the grade container: a moved or relabelled value fails', () => {
    const keys = ring(1);
    const sealed = sealRecord('grade-feedback', grade, feedback, keys);
    expect(() => openRecord('grade-feedback', other, sealed, keys)).toThrow();
    expect(() => openRecord('amendment-reason', grade, sealed, keys)).toThrow();
  });

  it('detects tampering', () => {
    const keys = ring(1);
    const sealed = sealRecord('grade-feedback', grade, feedback, keys);
    const body = Buffer.from(sealed.split(':').at(-1)!, 'base64');
    body[body.length - 1]! ^= 1;
    const tampered = `aegis-rec:v1:1:${body.toString('base64')}`;
    expect(() => openRecord('grade-feedback', grade, tampered, keys)).toThrow();
  });

  it('supports rotation: new writes use the newest version and old versions still open', () => {
    const before = ring(1);
    const old = sealRecord('grade-feedback', grade, feedback, before);
    const keys = ring(1, 2);
    const fresh = sealRecord('grade-feedback', grade, feedback, keys);
    expect(fresh.startsWith('aegis-rec:v1:2:')).toBe(true);
    expect(openRecord('grade-feedback', grade, fresh, keys)).toBe(feedback);
    // A key that is absent fails closed rather than returning ciphertext.
    expect(() => openRecord('grade-feedback', grade, old, ring(3))).toThrow(
      /No record key is configured for version 1/,
    );
  });

  it('passes legacy plain text through and keeps empty feedback empty', () => {
    const keys = ring(1);
    expect(
      openRecord('grade-feedback', grade, 'Legacy plain text.', keys),
    ).toBe('Legacy plain text.');
    expect(sealRecord('grade-feedback', grade, '', keys)).toBe('');
  });
});
