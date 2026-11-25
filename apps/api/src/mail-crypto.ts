import {
  createHash,
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto';
import { readKeyring } from './keyring';

export type MailPurpose = 'invitation' | 'recovery' | 'reset';

export function tokenDigest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Transient local-mail ciphertext. The associated data binds the ciphertext to
 * its purpose and to the exact token row, so a captured blob cannot be replayed
 * against a different token or purpose. Only the one-way hash of the bearer
 * token is ever persisted.
 *
 * The active `mail` key from the local keyring is used, exactly like invitation
 * mail. Rotation therefore requires draining or expiring transient mail first;
 * an operational rotate-with-in-flight-mail procedure is not implemented.
 */
export function encryptMail(
  purpose: MailPurpose,
  tokenId: string,
  token: string,
) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv(
    'aes-256-gcm',
    readKeyring().active('mail').material,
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
    readKeyring().active('mail').material,
    packed.subarray(0, 12),
    { authTagLength: 16 },
  );
  cipher.setAAD(Buffer.from(`${purpose}:${tokenId}:v1`));
  cipher.setAuthTag(packed.subarray(12, 28));
  return Buffer.concat([
    cipher.update(packed.subarray(28)),
    cipher.final(),
  ]).toString('utf8');
}
