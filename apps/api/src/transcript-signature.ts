import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { readKeyring, type KeyEntry, type Keyring } from './keyring';

/**
 * Signed transcripts (SRS M04-02).
 *
 * The keyring's `signing` purpose holds a 32-byte Ed25519 seed. Each issued PDF
 * is hashed with SHA-256 and the signature covers a domain-separated statement
 * naming the issue id, the key version and that digest, so a signature cannot be
 * replayed as a different issue or under a different key.
 *
 * A verifier needs only the file: its digest finds the issue record, and the
 * signature is checked against the public key of the recorded version. The
 * public keys are published, so the check can also be repeated offline.
 *
 * What it does not prove: that the marks are correct, or that the holder is the
 * student. It proves this university's signing key issued these exact bytes.
 */

const pkcs8Ed25519Prefix = Buffer.from(
  '302e020100300506032b657004220420',
  'hex',
);
const spkiEd25519Prefix = Buffer.from('302a300506032b6570032100', 'hex');

export function transcriptStatement(
  issueId: string,
  keyVersion: number,
  digest: Buffer,
) {
  return Buffer.from(
    `aegis-transcript:v1:${issueId}:${keyVersion}:${digest.toString('hex')}`,
  );
}

export function documentDigest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest();
}

function privateKey(key: KeyEntry): KeyObject {
  return createPrivateKey({
    key: Buffer.concat([pkcs8Ed25519Prefix, key.material]),
    format: 'der',
    type: 'pkcs8',
  });
}

function rawPublicKey(key: KeyEntry) {
  const der = createPublicKey(privateKey(key)).export({
    format: 'der',
    type: 'spki',
  });
  return der.subarray(spkiEd25519Prefix.length);
}

export function publicKeyFromRaw(raw: Buffer): KeyObject {
  return createPublicKey({
    key: Buffer.concat([spkiEd25519Prefix, raw]),
    format: 'der',
    type: 'spki',
  });
}

export function signTranscript(
  issueId: string,
  bytes: Uint8Array,
  registry: Keyring = readKeyring(),
) {
  const key = registry.active('signing');
  const digest = documentDigest(bytes);
  const signature = sign(
    null,
    transcriptStatement(issueId, key.version, digest),
    privateKey(key),
  );
  return { digest, signature, keyVersion: key.version };
}

export function verifyTranscriptSignature(
  issueId: string,
  keyVersion: number,
  digest: Buffer,
  signature: Buffer,
  registry: Keyring = readKeyring(),
) {
  let key: KeyEntry;
  try {
    key = registry.byVersion('signing', keyVersion);
  } catch {
    return false;
  }
  return verify(
    null,
    transcriptStatement(issueId, keyVersion, digest),
    publicKeyFromRaw(rawPublicKey(key)),
    signature,
  );
}

/** Every signing key version's public half; never the seed. */
export function transcriptVerificationKeys(registry: Keyring = readKeyring()) {
  return registry.versions('signing').map((key) => {
    const raw = rawPublicKey(key);
    return {
      algorithm: 'Ed25519' as const,
      version: key.version,
      publicKey: raw.toString('base64'),
      publicKeyPem: publicKeyFromRaw(raw)
        .export({ format: 'pem', type: 'spki' })
        .toString(),
      fingerprint: createHash('sha256').update(raw).digest('hex').slice(0, 16),
    };
  });
}
