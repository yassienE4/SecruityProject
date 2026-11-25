import { Prisma } from './generated/prisma/client';

/**
 * The shared eligibility lock/version protocol.
 *
 * ## Contract for receipt/scanning (#17), drafts (#18), publication (#19)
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
 *    `advanceEligibilityVersion(transaction, assignmentId, state.eligibilityVersion, enrollmentId)`
 *    — the version you read under the lock, and the one enrollment the event
 *    concerns, or `null` when it concerns the whole assignment. Only that
 *    student's drafts become stale; an unattributed advance makes every draft
 *    stale. The call is *idempotent within the
 *    transaction*: the `assignment_guard` already advances the revision when
 *    `due_at` or `max_score` changes, so the conditional `UPDATE` simply does
 *    nothing extra in that case. Either way the transaction ends exactly one
 *    revision ahead of what the caller read, and the value never decreases.
 * 5. **Publication marker.** `resultsPublishedAt` is NULL until the first
 *    published result. #19 sets it once, under the same `FOR UPDATE` lock, and
 *    it is immutable afterwards (`assignment_guard`). Once set the maximum score
 *    and the ordinary deadline are permanently frozen. It closes submission and
 *    grading for nobody: that follows from the *student's own* published revision.
 * 6. **Extensions join the same protocol.** Recording or editing an extension
 *    locks the assignment row, writes the `extension` row bound to the exact
 *    `(assignment_id, offering_id)` and `(enrollment_id, person_id, offering_id)`
 *    triple, and advances `eligibilityVersion` so any draft or receipt bound to
 *    the old version is visibly stale.
 * 7. **Receipts, attempts and scan verdicts join it too.** An attempt is created
 *    under the lock, and a scan verdict that can change which attempt is selected
 *    (and therefore whether publication is still held) takes the same lock and
 *    advances the same revision from the worker.
 *
 * `lockAssignment` returns `undefined` when the assignment does not exist, so
 * callers convert that into their own uniform denial rather than a 404 oracle.
 *
 * The SQL is written once in terms of a tiny `QueryRunner` port, so the Nest
 * service (Prisma) and the worker (a raw `pg` client) cannot drift into two
 * slightly different lock/version rules.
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
 * `(sql, parameters) → rows`. Prisma transactions and `pg` clients both adapt to
 * this in one line; nothing else about the contract depends on the driver.
 */
export type QueryRunner = <Row>(
  text: string,
  values: readonly unknown[],
) => Promise<Row[]>;

const lockSql = `SELECT id, offering_id AS "offeringId", due_at AS "dueAt",
  due_time_zone AS "dueTimeZone", max_score AS "maxScore",
  eligibility_version AS "eligibilityVersion",
  results_published_at AS "resultsPublishedAt", version
  FROM assignment WHERE id = $1::uuid FOR UPDATE`;

const advanceSql = `UPDATE assignment
  SET eligibility_version = eligibility_version + 1,
    eligibility_subject = $3::uuid
  WHERE id = $1::uuid AND eligibility_version = $2
  RETURNING eligibility_version AS "eligibilityVersion"`;

const readVersionSql = `SELECT eligibility_version AS "eligibilityVersion"
  FROM assignment WHERE id = $1::uuid`;

/**
 * Takes the one shared row lock and returns the authoritative eligibility state.
 * Every later flow must call this before reading anything eligibility-dependent.
 */
export async function lockAssignmentUsing(
  query: QueryRunner,
  assignmentId: string,
): Promise<AssignmentEligibilityState | undefined> {
  const rows = await query<AssignmentEligibilityState>(lockSql, [assignmentId]);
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
export async function advanceEligibilityVersionUsing(
  query: QueryRunner,
  assignmentId: string,
  fromVersion: number,
  subjectEnrollmentId: string | null,
): Promise<number> {
  const advanced = await query<{ eligibilityVersion: number }>(advanceSql, [
    assignmentId,
    fromVersion,
    subjectEnrollmentId,
  ]);
  if (advanced[0]) return advanced[0].eligibilityVersion;
  // The guard already moved it in this transaction; report the committed value.
  const rows = await query<{ eligibilityVersion: number }>(readVersionSql, [
    assignmentId,
  ]);
  return rows[0]?.eligibilityVersion ?? fromVersion;
}

/** Adapts a Prisma interactive transaction to the shared SQL port. */
export function prismaQuery(
  transaction: Prisma.TransactionClient,
): QueryRunner {
  return async <Row>(text: string, values: readonly unknown[]) =>
    transaction.$queryRawUnsafe<Row[]>(text, ...values);
}

export function lockAssignment(
  transaction: Prisma.TransactionClient,
  assignmentId: string,
): Promise<AssignmentEligibilityState | undefined> {
  return lockAssignmentUsing(prismaQuery(transaction), assignmentId);
}

export function advanceEligibilityVersion(
  transaction: Prisma.TransactionClient,
  assignmentId: string,
  fromVersion: number,
  subjectEnrollmentId: string | null,
): Promise<number> {
  return advanceEligibilityVersionUsing(
    prismaQuery(transaction),
    assignmentId,
    fromVersion,
    subjectEnrollmentId,
  );
}

/**
 * The revision one student's draft must be bound at or above to be current. It
 * must be read under the assignment lock by any flow that writes.
 */
export async function eligibilityFloor(
  transaction: Prisma.TransactionClient,
  assignmentId: string,
  enrollmentId: string,
): Promise<number> {
  const rows = await transaction.$queryRaw<{ floor: number }[]>`
    SELECT eligibility_floor(${assignmentId}::uuid, ${enrollmentId}::uuid) AS floor`;
  return rows[0]!.floor;
}
