import { z } from 'zod';
import type { Pool, PoolClient } from 'pg';
import {
  ClamAvScanner,
  scannerFromEnvironment,
  type ScanVerdict,
} from './private-file-scanner';
import {
  digestsEqual,
  privateFilesGuard,
  privateFilesRoot,
  readStoredPrivateFile,
  sha256Hex,
  type GuardResolver,
} from './private-file-store';
import {
  advanceEligibilityVersionUsing,
  lockAssignmentUsing,
  type QueryRunner,
} from './eligibility';
import { logger } from './logger';

/**
 * The private-file scan handler.
 *
 * Contract: a receipt becomes CLEAN only when this handler has (1) re-read the
 * stored artifact, (2) matched its byte count and SHA-256 to the receipt, (3) received a
 * clean ClamAV verdict for those exact bytes, and (4) committed the verdict in
 * a transaction that re-checks the row is still PENDING/ERROR. Every other
 * outcome is ERROR or REJECTED.
 *
 * Idempotency: duplicate jobs, replays after a crash and retries all converge
 * because the terminal transition is guarded by row state and the guarded
 * digest. A second clean delivery of an already-CLEAN row changes nothing.
 */

export const privateFileScanQueue = 'private_file.scan';

export const scanPayloadSchema = z.object({ privateFileId: z.uuid() }).strict();

export type ScanRecord = {
  id: string;
  storageKey: string;
  byteSize: number;
  contentSha256: string;
  status: string;
};

export type ScanHandlerDependencies = {
  pool: Pool;
  resolver: GuardResolver;
  scanner: ClamAvScanner | null;
  queue: string;
};

const transitions: Record<string, 'CLEAN' | 'REJECTED' | 'ERROR'> = {
  clean: 'CLEAN',
  infected: 'REJECTED',
  unavailable: 'ERROR',
};

/**
 * Read the receipt before scanning.
 *
 * This read is deliberately not `FOR UPDATE`: `pool.query` runs in autocommit,
 * so a row lock taken here would be released before the scan even starts and
 * would only create a false impression of serialization. The authoritative
 * lock is taken in the committing transaction below, which re-reads the row and
 * re-checks the digest there.
 */
async function claim(pool: Pool, id: string): Promise<ScanRecord | null> {
  const result = await pool.query<{
    id: string;
    storage_key: string;
    byte_size: number;
    content_sha256: string;
    status: string;
  }>(
    `SELECT id, storage_key, byte_size, content_sha256, status::text AS status
     FROM private_file
     WHERE id = $1 AND deleted_at IS NULL AND status IN ('PENDING','ERROR')`,
    [id],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    storageKey: row.storage_key,
    byteSize: row.byte_size,
    contentSha256: row.content_sha256,
    status: row.status,
  };
}

/**
 * Scan one receipt. Returns the applied transition for tests and operators,
 * and never throws for an expected refusal: a thrown error would make pg-boss
 * retry, which is correct for transient faults but must not be how a permanent
 * rejection is expressed.
 */
export async function scanPrivateFile(
  pool: Pool,
  resolver: GuardResolver,
  scanner: ClamAvScanner | null,
  id: string,
): Promise<
  | { applied: false; reason: string }
  | { applied: true; state: 'CLEAN' | 'REJECTED' | 'ERROR'; reason?: string }
> {
  const record = await claim(pool, id);
  if (!record) return { applied: false, reason: 'not-pending' };

  let verdict: ScanVerdict;
  try {
    const root = privateFilesRoot(resolver);
    const bytes = readStoredPrivateFile(root, record);
    // Re-verify immediately before scanning: what ClamAV sees must be exactly
    // what the receipt claims was stored.
    if (!digestsEqual(sha256Hex(bytes), record.contentSha256))
      throw new Error('digest-mismatch');
    if (bytes.byteLength !== record.byteSize) throw new Error('size-mismatch');
    if (!scanner) {
      verdict = { kind: 'unavailable', reason: 'scanner-unavailable' };
    } else {
      verdict = await scanner.scan(bytes);
    }
  } catch (error) {
    // A vanished or altered artifact is not "the scanner said nothing": it is a
    // distinct storage-integrity refusal, and it must stay distinguishable in
    // the receipt so an operator can tell it from a scanner outage.
    const integrity =
      error instanceof Error && /digest|size/.test(error.message);
    logger.error({
      event: 'private_file.scan.storage-refused',
      reason: integrity ? 'hash-mismatch' : 'storage-missing',
    });
    verdict = {
      kind: 'unavailable',
      reason: integrity ? 'hash-mismatch' : 'storage-missing',
    };
  }

  const next = transitions[verdict.kind]!;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // A verdict can change which attempt is selected, and therefore whether
    // publication is still held. That makes it an eligibility event, so it joins
    // the one shared protocol: take the assignment row lock *before* touching any
    // eligibility-dependent state, then advance the same revision. The
    // attempt→assignment binding itself is immutable identity (and unique per
    // receipt), so reading it first is not reading eligibility-dependent state.
    const query: QueryRunner = async <Row>(
      text: string,
      values: readonly unknown[],
    ) => {
      const result = await (client as PoolClient).query(text, [...values]);
      return result.rows as Row[];
    };
    const bound = await query<{
      assignmentId: string;
      enrollmentId: string;
    }>(
      `SELECT assignment_id AS "assignmentId",
         enrollment_id AS "enrollmentId" FROM submission_attempt
       WHERE private_file_id = $1`,
      [id],
    );
    const assignmentId = bound[0]?.assignmentId;
    const state = assignmentId
      ? await lockAssignmentUsing(query, assignmentId)
      : undefined;
    const locked = await client.query<{
      status: string;
      content_sha256: string;
    }>(
      `SELECT status::text AS status, content_sha256 FROM private_file
       WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
      [id],
    );
    const current = locked.rows[0];
    // A terminal verdict is never re-decided by a later delivery or retry.
    // ERROR is deliberately retryable: a transient outage must not permanently
    // strand an otherwise-valid upload, and the bytes are re-hashed above so a
    // retry can never bless substituted content.
    if (!current) {
      await client.query('COMMIT');
      return { applied: false, reason: 'already-decided' };
    }
    const retryable =
      current.status === 'PENDING' ||
      (current.status === 'ERROR' && verdict.kind !== 'unavailable');
    if (!retryable) {
      await client.query('COMMIT');
      return { applied: false, reason: 'already-decided' };
    }
    if (current.content_sha256 !== record.contentSha256) {
      await client.query('COMMIT');
      return { applied: false, reason: 'digest-changed' };
    }
    await client.query(
      `UPDATE private_file SET status = $2::"PrivateFileStatus",
         scanned_at = clock_timestamp(), scan_signature = $3,
         scan_engine = $4, scan_signature_version = $5,
         failure_reason = $6, scan_attempts = scan_attempts + 1
       WHERE id = $1`,
      [
        id,
        next,
        verdict.kind === 'clean'
          ? 'OK'
          : verdict.kind === 'infected'
            ? verdict.signature
            : null,
        verdict.kind === 'unavailable' ? null : verdict.engine,
        verdict.kind === 'unavailable' ? null : verdict.signatureVersion,
        verdict.kind === 'unavailable' ? verdict.reason : null,
      ],
    );
    if (assignmentId && state) {
      // The revision the worker read under the lock; advancing it here makes a
      // selection-visible verdict (clean or rejected) invalidate anything bound
      // to the previous revision.
      await advanceEligibilityVersionUsing(
        query,
        assignmentId,
        state.eligibilityVersion,
        bound[0]!.enrollmentId,
      );
    }
    await client.query(
      `INSERT INTO audit_event (id, action, target_id, correlation_id, outcome)
       VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), 'success')`,
      [
        next === 'CLEAN'
          ? 'private_file.scanned.clean'
          : next === 'REJECTED'
            ? 'private_file.scanned.rejected'
            : 'private_file.scanned.unavailable',
        id,
      ],
    );
    await client.query('COMMIT');
    return {
      applied: true,
      state: next,
      reason: verdict.kind === 'unavailable' ? verdict.reason : undefined,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function createScanHandler(dependencies: ScanHandlerDependencies) {
  return async (jobs: { data: unknown }[]) => {
    for (const job of jobs) {
      const payload = scanPayloadSchema.safeParse(job.data);
      if (!payload.success) {
        logger.error({ event: 'private_file.scan.payload-invalid' });
        continue;
      }
      const outcome = await scanPrivateFile(
        dependencies.pool,
        dependencies.resolver,
        dependencies.scanner,
        payload.data.privateFileId,
      );
      logger.info({
        event: 'private_file.scan.handled',
        applied: outcome.applied,
        state: outcome.applied ? outcome.state : undefined,
      });
    }
  };
}

/** Best-effort scanner for the worker process; null means every scan fails closed. */
export function resolveScanner(
  environment: Parameters<typeof scannerFromEnvironment>[0],
) {
  return scannerFromEnvironment(environment);
}

export { privateFilesGuard };
