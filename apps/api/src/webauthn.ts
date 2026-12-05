import { z } from 'zod';
import { readApiEnvironment } from './environment';

/**
 * SRS M01-07: WebAuthn relying-party settings and request shapes.
 *
 * The relying party is the deployment's own origin: the RP ID is its host
 * name and every ceremony must come from exactly that origin, so a passkey
 * registered here cannot be exercised by a look-alike domain (phishing
 * resistance is the reason to offer WebAuthn at all). User verification is
 * required, so a passkey is "something you have" plus a local PIN or biometric.
 */
export function relyingParty() {
  const origin = readApiEnvironment().APP_ORIGIN;
  return {
    origin,
    rpID: new URL(origin).hostname,
    rpName: 'Aegis LMS (synthetic)',
  };
}

/** A pending ceremony, held server-side in the session for 2 minutes. */
export type WebAuthnCeremony = {
  purpose: 'sign-in' | 'step-up' | 'register';
  userId: string;
  challenge: string;
  expiresAt: number;
};

export const ceremonyLifetime = 2 * 60 * 1000;
export const passkeyLimit = 10;

const base64url = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .max(4096);

/** The browser's assertion, as @simplewebauthn/browser returns it. */
export const authenticationResponseSchema = z
  .object({
    id: base64url,
    rawId: base64url,
    type: z.literal('public-key'),
    response: z
      .object({
        clientDataJSON: base64url,
        authenticatorData: base64url,
        signature: base64url,
        userHandle: base64url.optional(),
      })
      .strict(),
    clientExtensionResults: z.object({}).passthrough(),
    authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  })
  .strict();

/** The browser's attestation, as @simplewebauthn/browser returns it. */
export const registrationResponseSchema = z
  .object({
    id: base64url,
    rawId: base64url,
    type: z.literal('public-key'),
    response: z
      .object({
        clientDataJSON: base64url,
        attestationObject: base64url,
        authenticatorData: base64url.optional(),
        transports: z
          .array(
            z.enum([
              'ble',
              'cable',
              'hybrid',
              'internal',
              'nfc',
              'smart-card',
              'usb',
            ]),
          )
          .max(8)
          .optional(),
        publicKeyAlgorithm: z.number().int().optional(),
        publicKey: base64url.optional(),
      })
      .strict(),
    clientExtensionResults: z.object({}).passthrough(),
    authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  })
  .strict();

export const passkeyNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[\p{L}\p{N} ._'()-]+$/u);
