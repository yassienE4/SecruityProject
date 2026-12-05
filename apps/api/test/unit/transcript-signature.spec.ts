import { randomBytes, randomUUID, verify } from 'node:crypto';
import { parseKeyring } from '../../src/keyring';
import {
  documentDigest,
  publicKeyFromRaw,
  signTranscript,
  transcriptStatement,
  transcriptVerificationKeys,
  verifyTranscriptSignature,
} from '../../src/transcript-signature';

function ring(...versions: number[]) {
  return parseKeyring({
    formatVersion: 1,
    keys: [
      {
        purpose: 'totp',
        version: 1,
        id: 'totp-a',
        material: randomBytes(32).toString('hex'),
      },
      ...versions.map((version) => ({
        purpose: 'signing' as const,
        version,
        id: `signing-${version}`,
        material: randomBytes(32).toString('hex'),
      })),
    ],
  });
}

describe('signed transcripts (SRS M04-02)', () => {
  const pdf = Buffer.from('%PDF-1.4\nsynthetic transcript 81 / 100\n%%EOF\n');

  it('signs the exact bytes and verifies them under the recorded key version', () => {
    const keys = ring(1);
    const id = randomUUID();
    const signed = signTranscript(id, pdf, keys);
    expect(signed.keyVersion).toBe(1);
    expect(signed.signature).toHaveLength(64);
    expect(signed.digest.equals(documentDigest(pdf))).toBe(true);
    expect(
      verifyTranscriptSignature(id, 1, signed.digest, signed.signature, keys),
    ).toBe(true);
  });

  it('fails for one changed byte, another issue id, or another key', () => {
    const keys = ring(1);
    const id = randomUUID();
    const signed = signTranscript(id, pdf, keys);
    const edited = Buffer.from(pdf);
    edited.writeUInt8(
      edited.readUInt8(edited.length - 10) ^ 1,
      edited.length - 10,
    );
    expect(
      verifyTranscriptSignature(
        id,
        1,
        documentDigest(edited),
        signed.signature,
        keys,
      ),
    ).toBe(false);
    expect(
      verifyTranscriptSignature(
        randomUUID(),
        1,
        signed.digest,
        signed.signature,
        keys,
      ),
    ).toBe(false);
    expect(
      verifyTranscriptSignature(
        id,
        1,
        signed.digest,
        signed.signature,
        ring(1),
      ),
    ).toBe(false);
    // An unknown version fails closed instead of throwing.
    expect(
      verifyTranscriptSignature(id, 7, signed.digest, signed.signature, keys),
    ).toBe(false);
  });

  it('keeps old signatures valid after rotation and publishes only public halves', () => {
    const keys = ring(1, 2);
    const id = randomUUID();
    const signed = signTranscript(id, pdf, keys);
    expect(signed.keyVersion).toBe(2);
    const published = transcriptVerificationKeys(keys);
    expect(published.map((key) => key.version)).toEqual([2, 1]);
    const serialized = JSON.stringify(published);
    for (const version of [1, 2])
      expect(serialized).not.toContain(
        keys.byVersion('signing', version).material.toString('hex'),
      );
    // Offline check with nothing but the published key and the statement.
    const offline = publicKeyFromRaw(
      Buffer.from(published[0]!.publicKey, 'base64'),
    );
    expect(
      verify(
        null,
        transcriptStatement(id, 2, documentDigest(pdf)),
        offline,
        signed.signature,
      ),
    ).toBe(true);
    expect(published[0]!.publicKeyPem).toMatch(/^-----BEGIN PUBLIC KEY-----/);
  });
});
