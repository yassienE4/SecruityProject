import { Prisma } from './generated/prisma/client';

/**
 * The shared eligibility lock/version protocol.
 *
 * ## Contract for later tickets (#17 receipt/scanning, #18 drafts, #19 publication)
 *
 * 1. **One authority.** The `assignment` row is the only serialization point for
 *    anything that can change whether a submission was timely, which attempt is
 *    current, or whether a result is already published. Do not add a second lock
 *    table, advisory-lock keyspace or per-flow mutex.
 * 2. **Acquire first.** Inside your transaction, before reading any receipt,
 *    attempt, extension, draft or revision state, call
 *    `lockAssignment(transaction, assignmentId)`. It performs
 *    `SELECT ... FROM assignment WHERE id = $1 FOR UPDATE`, so concurrent flows
 *    on the same assignment strictly serialize.
 * 3. **Read the three authoritative fields** from the returned state:
 *    `eligibilityVersion`, `resultsPublishedAt`, `maxScore`. Bind drafts and
 *    feedback to the `eligibilityVersion` you read; reject a stale expected
 *    version with `409` rather than silently reinterpreting it.
 * 4. **Write, then advance once.** Call
 *    `advanceEligibilityVersion(transaction, assignmentId, state.eligibilityVersion)`
 *    — the version you read under the lock. The call is *idempotent within the
 *    transaction*: the `assignment_guard` already advances the revision when
 *    `due_at` or `max_score` changes, so the conditional `UPDATE` simply does
 *    nothing extra in that case. Either way the transaction ends exactly one
 *    revision ahead of what the caller read, and the value never decreases.
 * 5. **Publication marker.** `resultsPublishedAt` is NULL until the first
 *    published result. #19 sets it once, under the same `FOR UPDATE` lock, and
 *    it is immutable afterwards (`assignment_guard`). Once set the maximum score
 *    and the ordinary deadline are permanently frozen; only a separately
 *    approved amendment/reassessment flow may change a result.
 * 6. **Extensions join the same protocol.** Recording or editing an extension
 *    locks the assignment row, writes the `extension` row bound to the exact
 *    `(assignment_id, offering_id)` and `(enrollment_id, person_id, offering_id)`
 *    triple, and advances `eligibilityVersion` so any draft or receipt bound to
 *    the old version is visibly stale.
 *
 * `lockAssignment` returns `undefined` when the assignment does not exist, so
 * callers convert that into their own uniform denial rather than a 404 oracle.
 */

export type AssignmentEligibilityState = {
  id: string;
  offeringId: string;
  dueAt: Date;
  dueTimeZone: string;
  maxScore: number;
  eligibilityVersion: number;
  resultsPublishedAt: Date | null;
  version: number;
};

/**
 * Takes the one shared row lock and returns the authoritative eligibility state.
 * Every later flow must call this before reading anything eligibility-dependent.
 */
export async function lockAssignment(
  transaction: Prisma.TransactionClient,
  assignmentId: string,
): Promise<AssignmentEligibilityState | undefined> {
  const rows = await transaction.$queryRaw<AssignmentEligibilityState[]>`
    SELECT id, offering_id AS "offeringId", due_at AS "dueAt",
      due_time_zone AS "dueTimeZone", max_score AS "maxScore",
      eligibility_version AS "eligibilityVersion",
      results_published_at AS "resultsPublishedAt", version
    FROM assignment WHERE id = ${assignmentId}::uuid FOR UPDATE`;
  return rows[0];
}

/**
 * Advances the shared revision exactly once relative to `fromVersion`, the value
 * the caller read under the lock. Passing the value read (rather than
 * unconditionally incrementing) makes this safe when the same transaction also
 * changed `due_at`/`max_score`, because the row guard has already advanced it.
 *
 * Returns the revision the transaction will commit. Callers must already hold
 * the row lock via `lockAssignment`.
 */
export async function advanceEligibilityVersion(
  transaction: Prisma.TransactionClient,
  assignmentId: string,
  fromVersion: number,
): Promise<number> {
  const advanced = await transaction.$queryRaw<
    { eligibilityVersion: number }[]
  >`
    UPDATE assignment
    SET eligibility_version = eligibility_version + 1
    WHERE id = ${assignmentId}::uuid AND eligibility_version = ${fromVersion}
    RETURNING eligibility_version AS "eligibilityVersion"`;
  if (advanced[0]) return advanced[0].eligibilityVersion;
  // The guard already moved it in this transaction; report the committed value.
  const rows = await transaction.$queryRaw<{ eligibilityVersion: number }[]>`
    SELECT eligibility_version AS "eligibilityVersion" FROM assignment
    WHERE id = ${assignmentId}::uuid`;
  return rows[0]?.eligibilityVersion ?? fromVersion;
}
