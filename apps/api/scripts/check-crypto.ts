import assert from 'node:assert/strict';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { hash, verify, argon2id } from 'argon2';
import { generateSecret, generateSync, verifySync } from 'otplib';

async function main() {
  const password = randomBytes(32).toString('hex');
  const passwordHash = await hash(password, {
    type: argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 1,
  });
  assert.ok(await verify(passwordHash, password));
  assert.equal(await verify(passwordHash, 'wrong synthetic password'), false);
  const secret = generateSecret();
  const epoch = 1792436400;
  const token = generateSync({ secret, epoch });
  assert.ok(verifySync({ secret, token, epoch, epochTolerance: 0 }).valid);
  assert.equal(
    verifySync({ secret, token, epoch: epoch + 3600, epochTolerance: 0 }).valid,
    false,
  );
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const identity = Buffer.from('synthetic-person:factor-v1');
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(identity);
  const encrypted = Buffer.concat([
    cipher.update(secret, 'utf8'),
    cipher.final(),
  ]);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, {
    authTagLength: 16,
  });
  decipher.setAAD(identity);
  decipher.setAuthTag(cipher.getAuthTag());
  assert.equal(
    Buffer.concat([decipher.update(encrypted), decipher.final()]).toString(
      'utf8',
    ),
    secret,
  );
  const wrongIdentity = createDecipheriv('aes-256-gcm', key, nonce, {
    authTagLength: 16,
  });
  wrongIdentity.setAAD(Buffer.from('another-synthetic-person'));
  wrongIdentity.setAuthTag(cipher.getAuthTag());
  wrongIdentity.update(encrypted);
  assert.throws(() => wrongIdentity.final());
  console.log(
    'PASS: Argon2id native binding, TOTP valid/expired tokens and identity-bound AES-GCM compatibility. This library-only probe does not verify workflow replay prevention; run the MFA integration/browser suites.',
  );
}

void main().catch(() => {
  console.error('Crypto compatibility probe failed.');
  process.exitCode = 1;
});
