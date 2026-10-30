import { z } from 'zod';

/**
 * Submission-attempt policy: validation plus the rules this slice owns.
 *
 * Two invariants live here rather than being re-derived in each query:
 *
 * 1. **Timeliness is derived, never stored.** It compares the immutable
 *    completed-upload receipt instant with the student's *current* effective
 *    deadline (`COALESCE(extension.new_due_at, assignment.due_at)`). A client
 *    clock, an upload *start* time and a stored "timely" flag are all rejected as
 *    authorities: the first two are not trusted inputs, and a stored flag would
 *    go stale the moment an extension is recorded or corrected.
 * 2. **Selection is deterministic.** The selected attempt is the highest
 *    `attempt_number` among attempts that are both timely and clean. A later
 *    pending, rejected or error attempt never erases or downgrades an earlier
 *    eligible clean attempt, and a rejection never creates an extension.
 *
 * The shared lock/version contract is documented at
 * `docs/security/assignments-extensions-evidence.md` and implemented in
 * `apps/api/src/eligibility.ts`; this module adds no second lock.
 */

const identifier = z.uuid();

/**
 * The assignment upload route takes the exact assignment and the file. There is no
 * client-supplied receipt time here: the server records the instant at which the
 * complete body was stored, and the attempt's guard pins the copied value to that
 * receipt.
 */
export const submissionUploadFieldsSchema = z
  .object({
    assignmentId: identifier,
    filename: z.string().min(1).max(120),
  })
  .strict();

/** Any later, non-multipart create path must name both halves of the link. */
export const submissionCreateSchema = z
  .object({
    assignmentId: identifier,
    privateFileId: identifier,
  })
  .strict();

export const submissionQuerySchema = z
  .object({
    assignmentId: identifier.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

export const staffInspectionQuerySchema = z
  .object({
    assignmentId: identifier.optional(),
    offeringId: identifier.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

export type ScanState = 'PENDING' | 'CLEAN' | 'REJECTED' | 'ERROR';

/**
 * Only a clean scan of the exact stored digest makes an attempt usable for
 * assessment. Pending and error are *unresolved*; rejected is decided and never
 * becomes clean on a retry.
 */
export function attemptUsable(state: ScanState) {
  return state === 'CLEAN';
}

/**
 * Whether a scan outcome is still unresolved: it may yet become a clean verdict
 * on a later delivery of the same re-verified bytes, so publication of a result
 * that would depend on it must wait. `REJECTED` is decided (it can never become
 * clean) and `CLEAN` is decided, so neither holds publication.
 */
export function scanUnresolved(state: ScanState) {
  return state === 'PENDING' || state === 'ERROR';
}

/**
 * Timeliness of one receipt: the trusted instant of the completed upload against
 * the student's effective deadline. Equality is timely — the deadline instant is
 * the last accepted instant, not the first refused one.
 */
export function isTimely(receivedAt: Date, effectiveDeadline: Date) {
  return receivedAt.getTime() <= effectiveDeadline.getTime();
}

export type AttemptView = {
  id: string;
  attemptNumber: number;
  personId: string;
  receivedAt: Date;
  scanState: ScanState;
};

export type AttemptAssessment = {
  /** The attempt that assessment must bind to, or null when none qualifies. */
  eligibleAttemptId: string | null;
  eligibleAttemptNumber: number | null;
  /** A timely attempt whose scan has not resolved, so a result must wait. */
  publicationHeld: boolean;
  heldBy: { id: string; attemptNumber: number; scanState: ScanState }[];
  /** Count of attempts received after the effective deadline. */
  lateAttempts: number;
  /** True when at least one later attempt exists that is not usable. */
  aLaterAttemptIsNotEligible: boolean;
};

/**
 * The one selection rule.
 *
 * `attempts` must already be scoped to one student and one assignment. Ordering
 * is computed here from `attemptNumber` (the dense, lock-assigned sequence)
 * rather than trusted from the caller's array order.
 */
export function assessAttempts(
  attempts: readonly AttemptView[],
  effectiveDeadline: Date,
): AttemptAssessment {
  const ordered = [...attempts].sort(
    (left, right) => left.attemptNumber - right.attemptNumber,
  );
  let selected: AttemptView | undefined;
  const heldBy: AttemptAssessment['heldBy'] = [];
  let lateAttempts = 0;
  for (const attempt of ordered) {
    if (!isTimely(attempt.receivedAt, effectiveDeadline)) {
      lateAttempts += 1;
      continue;
    }
    // A late attempt is irrelevant to selection *and* to publication: it can
    // never become eligible by finishing its scan.
    if (attemptUsable(attempt.scanState)) selected = attempt;
    if (scanUnresolved(attempt.scanState))
      heldBy.push({
        id: attempt.id,
        attemptNumber: attempt.attemptNumber,
        scanState: attempt.scanState,
      });
  }
  return {
    eligibleAttemptId: selected?.id ?? null,
    eligibleAttemptNumber: selected?.attemptNumber ?? null,
    // Published results must not precede a still-unresolved timely scan, even
    // when an earlier clean attempt already exists: the pending attempt could
    // still become the selected one.
    publicationHeld: heldBy.length > 0,
    heldBy,
    lateAttempts,
    // The selected attempt is the highest timely clean one, so *any* later
    // attempt is necessarily either late or not clean — it exists, but it is not
    // the one assessment binds to. This is the fact the student and the marker
    // need to read together, so it is computed, not inferred from the array.
    aLaterAttemptIsNotEligible:
      selected !== undefined &&
      ordered.some((attempt) => attempt.attemptNumber > selected.attemptNumber),
  };
}

/**
 * The student-facing meaning of a scan state. Fixed wording so a UI cannot
 * invent a softer label: pending is not clean, rejected is not a resubmission
 * and error is not a pass.
 */
export function scanStateDescription(state: ScanState, timely: boolean) {
  const timeliness = timely
    ? 'Received by the server on or before your effective deadline.'
    : 'Received by the server after your effective deadline, so it cannot be selected.';
  switch (state) {
    case 'PENDING':
      return `Pending scan — not usable for assessment. ${timeliness}`;
    case 'CLEAN':
      return `Clean — usable for assessment when this attempt is the latest timely clean one. ${timeliness}`;
    case 'REJECTED':
      return `Rejected by the scanner — never downloadable and never selected. ${timeliness}`;
    case 'ERROR':
      return `Scan error — failed closed, not usable unless a retry reaches a clean verdict. ${timeliness}`;
  }
}
