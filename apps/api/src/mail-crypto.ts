import {
  createHash,
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto';
import { readEnvironment } from './environment';

export type MailPurpose = 'invitation' | 'recovery' | 'reset';

export function tokenDigest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Transient local-mail ciphertext. The associated data binds the ciphertext to
 * its purpose and to the exact token row, so a captured blob cannot be replayed
 * against a different token or purpose. Only the one-way hash of the bearer
 * token is ever persisted.
 */
export function encryptMail(
  purpose: MailPurpose,
  tokenId: string,
  token: string,
) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv(
    'aes-256-gcm',
    Buffer.from(readEnvironment().MAIL_KEY, 'hex'),
    nonce,
  );
  cipher.setAAD(Buffer.from(`${purpose}:${tokenId}:v1`));
  const ciphertext = Buffer.concat([
    cipher.update(token, 'utf8'),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString(
    'base64',
  );
}

export function decryptMail(
  purpose: MailPurpose,
  tokenId: string,
  encrypted: string,
) {
  const packed = Buffer.from(encrypted, 'base64');
  const cipher = createDecipheriv(
    'aes-256-gcm',
    Buffer.from(readEnvironment().MAIL_KEY, 'hex'),
    packed.subarray(0, 12),
  );
  cipher.setAAD(Buffer.from(`${purpose}:${tokenId}:v1`));
  cipher.setAuthTag(packed.subarray(12, 28));
  return Buffer.concat([
    cipher.update(packed.subarray(28)),
    cipher.final(),
  ]).toString('utf8');
}
