// RFC 6238 TOTP (SHA-1, 30-second step, six digits), shared by the k6 script
// and its node tests. It has no imports: k6 and node each pass their own
// HMAC-SHA1 as `hmac(keyBytes, messageBytes) -> Uint8Array`.

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32(text) {
  const clean = text.toUpperCase().replace(/=+$/, '');
  const bytes = [];
  let bits = 0;
  let value = 0;
  for (const character of clean) {
    const index = alphabet.indexOf(character);
    if (index < 0) throw new Error('TOTP seed is not base32');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

export function totp(seed, nowMs, hmac) {
  let counter = Math.floor(nowMs / 1000 / 30);
  const message = new Uint8Array(8);
  for (let index = 7; index >= 0; index -= 1) {
    message[index] = counter % 256;
    counter = Math.floor(counter / 256);
  }
  const digest = hmac(base32(seed), message);
  const offset = digest[digest.length - 1] & 0x0f;
  const code =
    (((digest[offset] & 0x7f) << 24) |
      (digest[offset + 1] << 16) |
      (digest[offset + 2] << 8) |
      digest[offset + 3]) %
    1_000_000;
  return String(code).padStart(6, '0');
}
