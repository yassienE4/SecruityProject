import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { generateSecret, generateSync } from 'otplib';
import { readEnvironment } from './environment';

export { generateSecret };

function key(version: number) {
  if (version !== 1) throw new Error('Unsupported MFA key version');
  return Buffer.from(readEnvironment().TOTP_KEY, 'hex');
}

export function encryptSeed(userId: string, secret: string, version = 1) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(version), nonce);
  cipher.setAAD(Buffer.from(`aegis:totp:${userId}:v${version}`));
  const encrypted = Buffer.concat([
    cipher.update(secret, 'utf8'),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString(
    'base64',
  );
}

export function decryptSeed(
  userId: string,
  encrypted: string,
  version: number,
) {
  const packed = Buffer.from(encrypted, 'base64');
  const cipher = createDecipheriv(
    'aes-256-gcm',
    key(version),
    packed.subarray(0, 12),
  );
  cipher.setAAD(Buffer.from(`aegis:totp:${userId}:v${version}`));
  cipher.setAuthTag(packed.subarray(12, 28));
  return Buffer.concat([
    cipher.update(packed.subarray(28)),
    cipher.final(),
  ]).toString('utf8');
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
