import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { generateSecret, generateSync } from 'otplib';
import { readKeyring, type Keyring } from './keyring';

export { generateSecret };

export type SealedSeed = {
  encrypted: string;
  keyVersion: number;
  keyId: string;
};

function associatedData(userId: string, version: number) {
  return Buffer.from(`aegis:totp:${userId}:v${version}`);
}

export function encryptSeed(
  userId: string,
  secret: string,
  registry: Keyring = readKeyring(),
): SealedSeed {
  const key = registry.active('totp');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key.material, nonce);
  cipher.setAAD(associatedData(userId, key.version));
  const encrypted = Buffer.concat([
    cipher.update(secret, 'utf8'),
    cipher.final(),
  ]);
  return {
    encrypted: Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString(
      'base64',
    ),
    keyVersion: key.version,
    keyId: key.id,
  };
}

export function decryptSeedWith(
  registry: Keyring,
  userId: string,
  encrypted: string,
  version: number,
) {
  // Unknown versions fail closed with a key-registry error rather than a
  // generic crypto failure, so operators can distinguish a missing key from a
  // corrupted ciphertext.
  const key = registry.byVersion('totp', version);
  const packed = Buffer.from(encrypted, 'base64');
  const cipher = createDecipheriv(
    'aes-256-gcm',
    key.material,
    packed.subarray(0, 12),
    { authTagLength: 16 },
  );
  cipher.setAAD(associatedData(userId, version));
  cipher.setAuthTag(packed.subarray(12, 28));
  return Buffer.concat([
    cipher.update(packed.subarray(28)),
    cipher.final(),
  ]).toString('utf8');
}

export function decryptSeed(
  userId: string,
  encrypted: string,
  version: number,
  registry: Keyring = readKeyring(),
) {
  return decryptSeedWith(registry, userId, encrypted, version);
}

export function acceptedStep(
  secret: string,
  code: string,
  milliseconds: number,
) {
  if (!/^\d{6}$/.test(code)) return undefined;
  const currentStep = Math.floor(milliseconds / 30000);
  for (const offset of [0, -1, 1]) {
    const step = currentStep + offset;
    const expected = generateSync({
      secret,
      epoch: step * 30,
      digits: 6,
      period: 30,
      algorithm: 'sha1',
    });
    if (timingSafeEqual(Buffer.from(code), Buffer.from(expected))) return step;
  }
  return undefined;
}
