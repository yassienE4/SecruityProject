import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { accountRequest, hasStatus } from '../account-request';

/**
 * SRS M01-07: the two browser ceremonies. The server issues the options and a
 * single-use challenge; the browser and authenticator do the cryptography; the
 * server verifies. Nothing here holds a secret.
 */

function optionsOf<T>(value: unknown): T {
  if (typeof value !== 'object' || value === null || !('options' in value))
    throw new Error('Rejected');
  return value.options as T;
}

export function passkeysSupported() {
  return browserSupportsWebAuthn();
}

/** Sign-in second factor or network step-up, whichever the server expects. */
export async function verifyWithPasskey() {
  const begun = await accountRequest('/api/auth/passkey/options', {});
  const response = await startAuthentication({
    optionsJSON: optionsOf<PublicKeyCredentialRequestOptionsJSON>(begun),
  });
  const result = await accountRequest('/api/auth/passkey', { response });
  if (!hasStatus(result, 'authenticated')) throw new Error('Rejected');
}

export async function registerPasskey(name: string) {
  const begun = await accountRequest('/api/account/passkeys/options', {});
  const response = await startRegistration({
    optionsJSON: optionsOf<PublicKeyCredentialCreationOptionsJSON>(begun),
  });
  const result = await accountRequest('/api/account/passkeys', {
    name,
    response,
  });
  if (!hasStatus(result, 'registered')) throw new Error('Rejected');
}
