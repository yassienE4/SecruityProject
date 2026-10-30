import { randomUUID } from 'node:crypto';
import { PayloadTooLargeException } from '@nestjs/common';
import type { Prisma } from './generated/prisma/client';
import { maxPdfBytes } from './private-file-policy';

const receiptAuditAction = 'private_file.received';
const scanTopic = 'private_file.scan';

export type ReceiptInput = {
  offeringId: string;
  ownerPersonId: string;
  originalFilename: string;
  storageKey: string;
  byteSize: number;
  contentSha256: string;
  /**
   * The action recorded for the accepted receipt. Intake through the standalone
   * private-file route records `private_file.received`; an assignment submission
   * records `submission.attempt.created` in addition, from its own caller.
   */
  auditAction?: string;
  actorId: string;
};

/**
 * The one path that records a trusted private-file receipt.
 *
 * Called only after the complete bounded body has been written, fsynced,
 * re-read and hashed. The receipt row, its mandatory audit event and the scan
 * outbox row commit in the caller's transaction, together with whatever domain
 * row the caller binds to it (an assignment attempt, for instance). Reusing this
 * helper rather than re-implementing the insert is what keeps the per-account
 * intake quotas and the outbox contract identical across intake routes.
 *
 * The receipt instant is `clock_timestamp()` on the server: no client clock, no
 * upload start time and no caller-supplied value participates. That instant is
 * copied into the attempt by the database itself and pinned by its guard.
 */
export async function recordPrivateFileReceipt(
  transaction: Prisma.TransactionClient,
  input: ReceiptInput,
) {
  if (input.byteSize <= 0 || input.byteSize > maxPdfBytes)
    throw new PayloadTooLargeException();
  // Per-account intake quota: bounded pending work per person, so one account
  // cannot fill the private volume or the scan queue.
  const pending = await transaction.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM private_file
    WHERE owner_person_id = ${input.ownerPersonId}::uuid
      AND deleted_at IS NULL
      AND status IN ('PENDING', 'ERROR')`;
  if ((pending[0]?.count ?? 0) >= 5) throw new PayloadTooLargeException();
  // Independent daily intake quota: bounded receipts per account, so a settled
  // or rejected file still cannot be used to fill the volume.
  const received = await transaction.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM private_file
    WHERE owner_person_id = ${input.ownerPersonId}::uuid
      AND deleted_at IS NULL
      AND received_at > statement_timestamp() - interval '24 hours'`;
  if ((received[0]?.count ?? 0) >= 20) throw new PayloadTooLargeException();

  const id = randomUUID();
  await transaction.$executeRaw`
    INSERT INTO private_file(
      id, offering_id, owner_person_id, storage_key, original_filename,
      byte_size, content_sha256
    ) VALUES (
      ${id}::uuid, ${input.offeringId}::uuid, ${input.ownerPersonId}::uuid,
      ${input.storageKey}, ${input.originalFilename}, ${input.byteSize},
      ${input.contentSha256}
    )`;
  await transaction.auditEvent.create({
    data: {
      action: input.auditAction ?? receiptAuditAction,
      actorId: input.actorId,
      targetId: id,
      correlationId: randomUUID(),
      outcome: 'success',
    },
  });
  await transaction.outboxEvent.create({
    data: {
      topic: scanTopic,
      dedupeKey: `private-file:${id}`,
      payload: { privateFileId: id },
    },
  });
  return id;
}
