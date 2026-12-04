import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { totp } from '../infra/capacity/totp.mjs';

// The k6 script supplies k6/crypto's HMAC; here node's stands in for it.
const hmacSha1 = (key, message) =>
  new Uint8Array(
    createHmac('sha1', Buffer.from(key)).update(Buffer.from(message)).digest(),
  );

// RFC 6238 appendix B, SHA-1 secret "12345678901234567890", last six digits.
const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

test('TOTP matches the RFC 6238 SHA-1 vectors', () => {
  assert.equal(totp(secret, 59 * 1000, hmacSha1), '287082');
  assert.equal(totp(secret, 1111111109 * 1000, hmacSha1), '081804');
  assert.equal(totp(secret, 1234567890 * 1000, hmacSha1), '005924');
  assert.equal(totp(secret, 2000000000 * 1000, hmacSha1), '279037');
});

test('TOTP accepts lower-case, padded base32 and rejects other characters', () => {
  assert.equal(
    totp(`${secret.toLowerCase()}====`, 59 * 1000, hmacSha1),
    '287082',
  );
  assert.throws(() => totp('NOT-BASE32!', 0, hmacSha1));
});
