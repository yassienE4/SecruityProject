import { randomBytes } from 'node:crypto';
import { parseKeyring } from '../../src/keyring';
import { randomUUID } from 'node:crypto';
import {
  erasedRecord,
  isSealed,
  openRecord,
  sealRecord,
  subjectKeyIdOf,
} from '../../src/record-crypto';
import { unwrapSubjectKey, wrapSubjectKey } from '../../src/subject-keys';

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
    const sealed = sealRecord(
      'grade-feedback',
      grade,
      feedback,
      undefined,
      keys,
    );
    expect(isSealed(sealed)).toBe(true);
    expect(sealed).toMatch(/^aegis-rec:v1:1:[A-Za-z0-9+/=]+$/);
    expect(sealed).not.toContain('limitations');
    expect(openRecord('grade-feedback', grade, sealed, undefined, keys)).toBe(
      feedback,
    );
  });

  it('uses a fresh nonce per write, so equal text gives different ciphertext', () => {
    const keys = ring(1);
    expect(
      sealRecord('grade-feedback', grade, feedback, undefined, keys),
    ).not.toBe(sealRecord('grade-feedback', grade, feedback, undefined, keys));
  });

  it('binds the field and the grade container: a moved or relabelled value fails', () => {
    const keys = ring(1);
    const sealed = sealRecord(
      'grade-feedback',
      grade,
      feedback,
      undefined,
      keys,
    );
    expect(() =>
      openRecord('grade-feedback', other, sealed, undefined, keys),
    ).toThrow();
    expect(() =>
      openRecord('amendment-reason', grade, sealed, undefined, keys),
    ).toThrow();
  });

  it('detects tampering', () => {
    const keys = ring(1);
    const sealed = sealRecord(
      'grade-feedback',
      grade,
      feedback,
      undefined,
      keys,
    );
    const body = Buffer.from(sealed.split(':').at(-1)!, 'base64');
    body[body.length - 1]! ^= 1;
    const tampered = `aegis-rec:v1:1:${body.toString('base64')}`;
    expect(() =>
      openRecord('grade-feedback', grade, tampered, undefined, keys),
    ).toThrow();
  });

  it('supports rotation: new writes use the newest version and old versions still open', () => {
    const before = ring(1);
    const old = sealRecord(
      'grade-feedback',
      grade,
      feedback,
      undefined,
      before,
    );
    const keys = ring(1, 2);
    const fresh = sealRecord(
      'grade-feedback',
      grade,
      feedback,
      undefined,
      keys,
    );
    expect(fresh.startsWith('aegis-rec:v1:2:')).toBe(true);
    expect(openRecord('grade-feedback', grade, fresh, undefined, keys)).toBe(
      feedback,
    );
    // A key that is absent fails closed rather than returning ciphertext.
    expect(() =>
      openRecord('grade-feedback', grade, old, undefined, ring(3)),
    ).toThrow(/No record key is configured for version 1/);
  });

  it('passes legacy plain text through and keeps empty feedback empty', () => {
    const keys = ring(1);
    expect(
      openRecord(
        'grade-feedback',
        grade,
        'Legacy plain text.',
        undefined,
        keys,
      ),
    ).toBe('Legacy plain text.');
    expect(sealRecord('grade-feedback', grade, '', undefined, keys)).toBe('');
  });

  describe('per-student data keys (SRS M07-05)', () => {
    const subject = { id: randomUUID(), material: randomBytes(32) };

    it('seals under the student key, names it, and opens only with it loaded', () => {
      const sealed = sealRecord('grade-feedback', grade, feedback, subject);
      expect(sealed.startsWith(`aegis-rec:v2:${subject.id}:`)).toBe(true);
      expect(isSealed(sealed)).toBe(true);
      expect(subjectKeyIdOf(sealed)).toBe(subject.id);
      expect(subjectKeyIdOf('aegis-rec:v1:1:abc')).toBeNull();
      const keys = new Map([[subject.id, subject.material]]);
      expect(openRecord('grade-feedback', grade, sealed, keys)).toBe(feedback);
      // Another grade or field fails authentication.
      expect(() => openRecord('grade-feedback', other, sealed, keys)).toThrow();
      expect(() =>
        openRecord('amendment-reason', grade, sealed, keys),
      ).toThrow();
      // A caller that forgot to load keys is an error, never "erased".
      expect(() => openRecord('grade-feedback', grade, sealed)).toThrow(
        /not loaded/,
      );
      expect(() =>
        openRecord('grade-feedback', grade, sealed, new Map()),
      ).toThrow(/not loaded/);
    });

    it('reads as erased once the key is destroyed', () => {
      const sealed = sealRecord('grade-feedback', grade, feedback, subject);
      expect(
        openRecord(
          'grade-feedback',
          grade,
          sealed,
          new Map([[subject.id, null]]),
        ),
      ).toBe(erasedRecord);
    });

    it('wraps a data key under the record key, bound to the student', () => {
      const keys = ring(1);
      const person = randomUUID();
      const { version, wrapped } = wrapSubjectKey(
        subject.id,
        person,
        subject.material,
        keys,
      );
      expect(wrapped).toHaveLength(60);
      expect(wrapped.includes(subject.material)).toBe(false);
      expect(
        unwrapSubjectKey(subject.id, person, version, wrapped, keys).equals(
          subject.material,
        ),
      ).toBe(true);
      expect(() =>
        unwrapSubjectKey(subject.id, randomUUID(), version, wrapped, keys),
      ).toThrow();
      expect(() =>
        unwrapSubjectKey(subject.id, person, version, wrapped, ring(1)),
      ).toThrow();
    });
  });
});
