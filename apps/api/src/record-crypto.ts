import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readKeyring, type Keyring } from './keyring';

/**
 * Column-level encryption of sensitive academic free text (SRS M07-02).
 *
 * Grade feedback and the reason recorded for a grade correction are written
 * about a named student and are the most sensitive free text the LMS stores.
 * They are sealed in the application with AES-256-GCM under the dedicated
 * `record` key purpose before they reach PostgreSQL, so a database dump, a
 * replica, a backup restored without the keyring, or an over-broad SQL grant
 * yields ciphertext only. Disk encryption (LUKS2) remains underneath.
 *
 * Envelope: `aegis-rec:v1:<keyVersion>:<base64(nonce12 | tag16 | ciphertext)>`.
 * The associated data binds the field name, the grade container and the key
 * version, so a value cannot be moved to another student's record or reused as
 * a different field without failing authentication. Because the context is the
 * grade container, the same ciphertext is valid in `grade_draft`,
 * `grade_publication` and `grade_amendment`, and publication copies it byte for
 * byte; the database guards that compare those columns keep working.
 *
 * What it does not protect against: a compromised application process (it holds
 * the key), or someone holding both a dump and the keyring. Scores and email
 * addresses stay plaintext on purpose: the database's range checks, publication
 * guards and login lookup need them.
 *
 * Rows written before this change are stored as plain text and are returned
 * unchanged; published revisions are immutable, so they are not rewritten.
 *
 * SRS M07-05 adds the v2 envelope, `aegis-rec:v2:<subjectKeyId>:<base64>`,
 * sealed under a random per-student data key that is itself stored only wrapped
 * by the `record` key (see subject-keys.ts). Destroying that wrapped key on an
 * approved erasure makes every v2 envelope about the student unreadable at once
 * (crypto-shredding), while the rows, scores and audit trail stay.
 */

export type RecordField = 'grade-feedback' | 'amendment-reason';

/** A live per-student data key (SRS M07-05), unwrapped for this request only. */
export type SubjectKey = { readonly id: string; readonly material: Buffer };

/**
 * The per-student data keys a set of envelopes needs, by key id. `null` is a
 * key destroyed by an approved erasure: its envelopes read as `erasedRecord`.
 */
export type SubjectKeys = ReadonlyMap<string, Buffer | null>;

/** What a reader sees in place of free text whose data key was destroyed. */
export const erasedRecord =
  '[Removed: this text was erased after an approved erasure request.]';

const prefix = 'aegis-rec:v1:';
const subjectPrefix = 'aegis-rec:v2:';
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function associatedData(field: RecordField, context: string, version: number) {
  return Buffer.from(`aegis:record:${field}:${context}:v${version}`);
}

function subjectAssociatedData(
  field: RecordField,
  context: string,
  keyId: string,
) {
  return Buffer.from(`aegis:record:v2:${field}:${context}:${keyId}`);
}

export function isSealed(stored: string) {
  return stored.startsWith(prefix) || stored.startsWith(subjectPrefix);
}

/** The per-student key id a v2 envelope names, or null for anything else. */
export function subjectKeyIdOf(stored: string | null | undefined) {
  if (!stored?.startsWith(subjectPrefix)) return null;
  const id = stored.slice(subjectPrefix.length, subjectPrefix.length + 36);
  return uuidPattern.test(id) &&
    stored.charAt(subjectPrefix.length + 36) === ':'
    ? id
    : null;
}

function encrypt(material: Buffer, aad: Buffer, plaintext: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', material, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString(
    'base64',
  );
}

function decrypt(material: Buffer, aad: Buffer, body: string) {
  const packed = Buffer.from(body, 'base64');
  if (packed.length < 28) throw new Error('Malformed record envelope');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    material,
    packed.subarray(0, 12),
    { authTagLength: 16 },
  );
  decipher.setAAD(aad);
  decipher.setAuthTag(packed.subarray(12, 28));
  return Buffer.concat([
    decipher.update(packed.subarray(28)),
    decipher.final(),
  ]).toString('utf8');
}

/**
 * Seal free text. With a subject key it is a v2 envelope under that student's
 * data key (SRS M07-05), which an erasure can later destroy; without one it is
 * the v1 envelope under the shared `record` key.
 */
export function sealRecord(
  field: RecordField,
  context: string,
  plaintext: string,
  subject?: SubjectKey | null,
  registry?: Keyring,
): string {
  // An empty body carries no personal data and stays empty, so "no feedback"
  // is still visible to the database guards and to readers.
  if (plaintext === '') return '';
  if (subject)
    return `${subjectPrefix}${subject.id}:${encrypt(
      subject.material,
      subjectAssociatedData(field, context, subject.id),
      plaintext,
    )}`;
  const key = (registry ?? readKeyring()).active('record');
  return `${prefix}${key.version}:${encrypt(
    key.material,
    associatedData(field, context, key.version),
    plaintext,
  )}`;
}

export function openRecord(
  field: RecordField,
  context: string,
  stored: string,
  keys?: SubjectKeys | null,
  registry?: Keyring,
): string {
  if (stored.startsWith(subjectPrefix)) {
    const id = subjectKeyIdOf(stored);
    if (!id) throw new Error('Malformed record envelope');
    // A caller that did not load the keys is a programming error, not an
    // erasure: fail loudly rather than show "erased" for live text.
    if (!keys?.has(id)) throw new Error('Subject key was not loaded');
    const material = keys.get(id);
    if (material === null) return erasedRecord;
    return decrypt(
      material!,
      subjectAssociatedData(field, context, id),
      stored.slice(subjectPrefix.length + 37),
    );
  }
  if (!isSealed(stored)) return stored;
  const rest = stored.slice(prefix.length);
  const separator = rest.indexOf(':');
  const version = Number(rest.slice(0, separator));
  if (separator < 1 || !Number.isInteger(version))
    throw new Error('Malformed record envelope');
  // An unknown version fails closed with the registry's own error.
  const key = (registry ?? readKeyring()).byVersion('record', version);
  return decrypt(
    key.material,
    associatedData(field, context, version),
    rest.slice(separator + 1),
  );
}
