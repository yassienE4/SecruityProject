export { decryptMail, encryptMail, tokenDigest } from './mail-crypto';

import { decryptMail, encryptMail } from './mail-crypto';

/**
 * Invitation mail uses the shared transient-mail envelope with the
 * `invitation` purpose as associated data.
 */
export function encryptInvitation(tokenId: string, token: string) {
  return encryptMail('invitation', tokenId, token);
}

export function decryptInvitation(tokenId: string, encrypted: string) {
  return decryptMail('invitation', tokenId, encrypted);
}
