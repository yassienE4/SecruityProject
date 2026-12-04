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
 */

export type RecordField = 'grade-feedback' | 'amendment-reason';

const prefix = 'aegis-rec:v1:';

function associatedData(field: RecordField, context: string, version: number) {
  return Buffer.from(`aegis:record:${field}:${context}:v${version}`);
}

export function isSealed(stored: string) {
  return stored.startsWith(prefix);
}

export function sealRecord(
  field: RecordField,
  context: string,
  plaintext: string,
  registry?: Keyring,
): string {
  // An empty body carries no personal data and stays empty, so "no feedback"
  // is still visible to the database guards and to readers.
  if (plaintext === '') return '';
  const key = (registry ?? readKeyring()).active('record');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key.material, nonce);
  cipher.setAAD(associatedData(field, context, key.version));
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  return `${prefix}${key.version}:${Buffer.concat([
    nonce,
    cipher.getAuthTag(),
    ciphertext,
  ]).toString('base64')}`;
}

export function openRecord(
  field: RecordField,
  context: string,
  stored: string,
  registry?: Keyring,
): string {
  if (!isSealed(stored)) return stored;
  const rest = stored.slice(prefix.length);
  const separator = rest.indexOf(':');
  const version = Number(rest.slice(0, separator));
  if (separator < 1 || !Number.isInteger(version))
    throw new Error('Malformed record envelope');
  // An unknown version fails closed with the registry's own error.
  const key = (registry ?? readKeyring()).byVersion('record', version);
  const packed = Buffer.from(rest.slice(separator + 1), 'base64');
  if (packed.length < 28) throw new Error('Malformed record envelope');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key.material,
    packed.subarray(0, 12),
    { authTagLength: 16 },
  );
  decipher.setAAD(associatedData(field, context, version));
  decipher.setAuthTag(packed.subarray(12, 28));
  return Buffer.concat([
    decipher.update(packed.subarray(28)),
    decipher.final(),
  ]).toString('utf8');
}
