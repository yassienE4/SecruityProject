import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from './database.service';
import { verifyTranscriptSignature } from './transcript-signature';

/**
 * SRS M04-02: anyone holding a transcript PDF can check that this university
 * issued exactly those bytes. The answer names only the issue id, its instant,
 * the key version and the number of results, all of which the file itself
 * already shows; it never names the student, a mark or a course, so the check
 * cannot be used to learn anything the holder does not already have.
 */
@Injectable()
export class TranscriptVerificationService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  async verify(digestHex: string) {
    const digest = Buffer.from(digestHex, 'hex');
    const row = (
      await this.database.$queryRaw<
        {
          id: string;
          issuedAt: Date;
          keyVersion: number;
          signature: Buffer;
          resultCount: number;
        }[]
      >`SELECT id, issued_at AS "issuedAt",
          signing_key_version AS "keyVersion", signature,
          result_count AS "resultCount"
        FROM transcript_issue WHERE document_sha256 = ${digest}`
    )[0];
    // The stored signature is re-checked, so an inserted or altered row in the
    // database alone cannot make a forged file verify.
    const valid =
      row !== undefined &&
      verifyTranscriptSignature(
        row.id,
        row.keyVersion,
        digest,
        Buffer.from(row.signature),
      );
    await this.database.auditEvent.create({
      data: {
        action: 'transcript.verified',
        actorId: null,
        targetId: valid ? row!.id : null,
        correlationId: randomUUID(),
        outcome: valid ? 'success' : 'denied',
      },
    });
    if (!valid) return { valid: false as const };
    return {
      valid: true as const,
      issueId: row!.id,
      issuedAt: row!.issuedAt,
      keyVersion: row!.keyVersion,
      algorithm: 'Ed25519' as const,
      signature: Buffer.from(row!.signature).toString('base64'),
      statement: `aegis-transcript:v1:${row!.id}:${row!.keyVersion}:${digestHex}`,
      resultCount: row!.resultCount,
    };
  }
}
