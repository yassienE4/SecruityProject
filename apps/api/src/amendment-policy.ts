import { z } from 'zod';
import { draftFeedbackSchema, draftScoreSchema } from './grade-policy';
import type { ScanState } from './submission-policy';
import { openRecord, type SubjectKeys } from './record-crypto';

/**
 * Grade-amendment policy: validation plus the decisions this slice owns.
 *
 * A published result (#19) is immutable. The only way a mark changes is a
 * *reasoned* proposal that names one exact published revision, one exact attempt,
 * one exact score, one exact feedback body and the reason for the correction, and
 * that a *second, independent person* approves inside the committing transaction.
 * The rules are collected here as pure functions over facts that were read under
 * the shared assignment row lock, so the service cannot quietly re-derive them and
 * the unit seam can exercise them without a database.
 *
 * The shape of the guarantee:
 *
 * 1. **A proposal is exact, never a "current best".** The attempt is named by the
 *    requester and is never re-selected — not at request time and not on
 *    approval. The approved revision is always `expectedRevision + 1`.
 * 2. **Independence is a property of people, not accounts.** The approver's
 *    `personId` must differ from the requester's *and* from the student's, so a
 *    second account of the same person is not an independent reviewer.
 * 3. **Every refusal has a fixed reason.** The reason a reviewer reads is the
 *    reason the server decided, and it is reported on the surface the reviewer
 *    acts on rather than invented in an error envelope (`SafeErrorFilter` returns
 *    status only).
 * 4. **The frozen denominator is not part of the correction.** An amendment
 *    corrects the mark; `maximumScore`, `dueAt` and extensions are carried
 *    forward unchanged.
 */

const identifier = z.uuid();

/**
 * Amendments live on the reviewed `grade` resource kind.
 * `privilegePermissionKind()` maps every `amendment.*` action to `'grade'`, so a
 * grant on `attempt`, `assignment` or `learning` can never authorize a request or
 * a decision, and a grade grant authorizes nothing beyond its own action.
 */
export const AMENDMENT_KIND = 'grade';

/**
 * A reason is required, bounded and plain text. It must actually say something:
 * the database also enforces a trimmed minimum, so a body of ten spaces is
 * refused here rather than at the SQL boundary.
 */
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f]/;

export const amendmentReasonSchema = z
  .string()
  .max(1000)
  .refine(
    (value) => value.trim().length >= 10,
    'A reason must describe the correction in at least ten characters',
  )
  .refine(
    (value) => !CONTROL_CHARACTERS.test(value),
    'Control characters are not allowed in the reason',
  );

/**
 * The proposal body.
 *
 * It names the *container* (`gradeId`), the revision the requester actually read
 * (`expectedRevision`), and the exact replacement payload. There is deliberately
 * no field for the student, the assignment, the enrollment, the offering, the
 * frozen denominator or the requester: those are read from the container and from
 * the session, so a body cannot substitute a different student's record.
 *
 * `proposedFeedback` is plain text and is never normalised into markup; it is
 * validated by the same rule as a draft's feedback, so what a requester types is
 * exactly what a reviewer and the student receive.
 */
export const amendmentRequestSchema = z
  .object({
    gradeId: identifier,
    expectedRevision: z.coerce.number().int().min(1).max(1_000_000),
    attemptId: identifier,
    proposedScore: draftScoreSchema,
    proposedFeedback: draftFeedbackSchema.default(''),
    reason: amendmentReasonSchema,
  })
  .strict();

/**
 * The decision body.
 *
 * There is deliberately no payload field. A decision is about the request that
 * exists; changing the attempt, the score, the feedback or the reason is a new
 * request, never an edit of an approved one. Sending one is a `400`.
 */
export const amendmentDecisionSchema = z
  .object({
    decision: z.enum(['APPROVE', 'REJECT']),
    expectedVersion: z.coerce.number().int().nonnegative(),
  })
  .strict();

/** The listing query. Bounded, and optionally narrowed to one container. */
export const amendmentQuerySchema = z
  .object({
    gradeId: identifier.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

/**
 * Why a correction cannot be proposed. Fixed codes with fixed wording, so the
 * reason a requester reads is the reason the server decided.
 */
export type AmendmentRequestBlocker =
  | 'NO_PUBLISHED_RESULT'
  | 'STALE_EXPECTED_REVISION'
  | 'ATTEMPT_NOT_LIVE'
  | 'ATTEMPT_NOT_CLEAN'
  | 'SCORE_OUTSIDE_FROZEN_MAXIMUM'
  | 'PAYLOAD_UNCHANGED'
  | 'OPEN_REQUEST_EXISTS';

/**
 * Why an already-recorded request cannot be decided now. These are *state*
 * conflicts (`409`); an independence conflict is a denial (`403`) and is a
 * separate list, because "not you" is not the same answer as "not now".
 */
export type AmendmentDecisionBlocker =
  | 'ALREADY_DECIDED'
  | 'STALE_VERSION'
  | 'REQUEST_EXPIRED'
  | 'TARGET_NO_LONGER_LATEST'
  | 'REQUESTER_NO_LONGER_ELIGIBLE';

/** Why this person may not decide this request, whoever they are signed in as. */
export type AmendmentIndependenceBlocker =
  'APPROVER_IS_REQUESTER' | 'APPROVER_OWNS_RECORD';

const requestBlockerDescriptions: Record<AmendmentRequestBlocker, string> = {
  NO_PUBLISHED_RESULT:
    'There is no published result for this student on this assignment, so there is nothing a correction could replace. A draft is not a result.',
  STALE_EXPECTED_REVISION:
    'The published revision changed after this request was prepared. A correction must name the revision that is current now; a stale request is refused rather than reinterpreted.',
  ATTEMPT_NOT_LIVE:
    'The named submission attempt is no longer present. A correction binds the exact attempt that was assessed and never re-selects one.',
  ATTEMPT_NOT_CLEAN:
    'The named submission attempt is not cleanly scanned, so it cannot be the assessed work a published mark refers to.',
  SCORE_OUTSIDE_FROZEN_MAXIMUM:
    'The proposed score is outside the maximum score frozen at the first publication. An amendment corrects the mark, never the denominator.',
  PAYLOAD_UNCHANGED:
    'The proposal is identical to the published value. A request that changes nothing is not an amendment.',
  OPEN_REQUEST_EXISTS:
    'A pending or approved request already exists for this published revision. A second live request would be a second competing decision about one mark.',
};

const decisionBlockerDescriptions: Record<AmendmentDecisionBlocker, string> = {
  ALREADY_DECIDED:
    'This request has already been decided. A decided amendment is final and cannot be decided again.',
  STALE_VERSION:
    'This request moved after it was read. Refresh before deciding: a decision is applied to exactly the version the reviewer saw.',
  REQUEST_EXPIRED:
    'This request expired before it was decided. An expired request cannot be approved; a fresh request is required.',
  TARGET_NO_LONGER_LATEST:
    'The published revision this request corrects is no longer the latest one, so the approval would not append the next revision.',
  REQUESTER_NO_LONGER_ELIGIBLE:
    'The requester no longer holds the current academic authority they proposed under. A correction needs a requester who could still make the request.',
};

const independenceBlockerDescriptions: Record<
  AmendmentIndependenceBlocker,
  string
> = {
  APPROVER_IS_REQUESTER:
    'An amendment must be decided by a different person from the one who requested it. An alternate account of the same person is not independent.',
  APPROVER_OWNS_RECORD:
    'A person cannot decide a correction to their own student record, even holding the approval action.',
};

export function describeRequestBlocker(blocker: AmendmentRequestBlocker) {
  return requestBlockerDescriptions[blocker];
}

export function describeDecisionBlocker(blocker: AmendmentDecisionBlocker) {
  return decisionBlockerDescriptions[blocker];
}

export function describeIndependenceBlocker(
  blocker: AmendmentIndependenceBlocker,
) {
  return independenceBlockerDescriptions[blocker];
}

/** One published revision, as read under the shared assignment lock. */
export type PublishedTarget = {
  revision: number;
  attemptId: string;
  score: number;
  feedback: string;
  maximumScore: number;
};

export type AmendmentRequestReadiness = {
  ready: boolean;
  blockers: AmendmentRequestBlocker[];
  description: string;
};

/**
 * The single request decision.
 *
 * `latest` is the highest published revision of the container, or `null` when
 * nothing has been published. `attempt` is the named attempt *as the database
 * knows it*: whether it is live, whether it is clean, and whether it actually
 * belongs to this container's student, assignment and enrollment. An attempt that
 * belongs to somebody else is not a blocker here — it is a uniform denial in the
 * service, because naming another student's attempt is a different answer from
 * naming a bad score.
 */
export function amendmentRequestReadiness(input: {
  expectedRevision: number;
  latest: PublishedTarget | null;
  proposed: { attemptId: string; score: number; feedback: string };
  attempt: { live: boolean; scanState: ScanState } | null;
  openRequestExists?: boolean;
}): AmendmentRequestReadiness {
  const blockers: AmendmentRequestBlocker[] = [];
  if (!input.latest) {
    blockers.push('NO_PUBLISHED_RESULT');
  } else {
    if (input.expectedRevision !== input.latest.revision)
      blockers.push('STALE_EXPECTED_REVISION');
    if (!input.attempt) {
      blockers.push('ATTEMPT_NOT_LIVE');
    } else {
      if (!input.attempt.live) blockers.push('ATTEMPT_NOT_LIVE');
      if (input.attempt.scanState !== 'CLEAN')
        blockers.push('ATTEMPT_NOT_CLEAN');
    }
    if (input.proposed.score > input.latest.maximumScore)
      blockers.push('SCORE_OUTSIDE_FROZEN_MAXIMUM');
    if (
      input.proposed.attemptId === input.latest.attemptId &&
      input.proposed.score === input.latest.score &&
      input.proposed.feedback === input.latest.feedback
    )
      blockers.push('PAYLOAD_UNCHANGED');
  }
  if (input.openRequestExists) blockers.push('OPEN_REQUEST_EXISTS');

  return {
    ready: blockers.length === 0,
    blockers,
    description: blockers.length
      ? blockers.map((blocker) => requestBlockerDescriptions[blocker]).join(' ')
      : `This proposal corrects published revision ${input.expectedRevision}: it names one exact attempt, a score inside the frozen denominator and the immutable reason for the change. It becomes a new published result only after an independent person approves it.`,
  };
}

export function amendmentIndependence(input: {
  requesterPersonId: string;
  studentPersonId: string;
  approverPersonId: string;
}) {
  const blockers: AmendmentIndependenceBlocker[] = [];
  // Compared on person identity, never on account identity: a second account of
  // the requester is the same person and is therefore not independent.
  if (input.approverPersonId === input.requesterPersonId)
    blockers.push('APPROVER_IS_REQUESTER');
  if (input.approverPersonId === input.studentPersonId)
    blockers.push('APPROVER_OWNS_RECORD');
  return blockers;
}

export type AmendmentDecisionReadiness = {
  ready: boolean;
  blockers: AmendmentDecisionBlocker[];
  description: string;
};

/**
 * The single decision decision. `expectedVersion` is only supplied when a caller
 * is actually deciding; a read of the surface reports the other blockers without
 * pretending the viewer's version is stale.
 */
export function amendmentDecisionReadiness(input: {
  status: string;
  version: number;
  expectedVersion?: number;
  expiresAt: Date;
  now: Date;
  latestRevision: number | null;
  expectedRevision: number;
  requesterEligible: boolean;
}): AmendmentDecisionReadiness {
  const blockers: AmendmentDecisionBlocker[] = [];
  if (input.status !== 'PENDING') blockers.push('ALREADY_DECIDED');
  else {
    if (
      input.expectedVersion !== undefined &&
      input.version !== input.expectedVersion
    )
      blockers.push('STALE_VERSION');
    if (input.now.getTime() > input.expiresAt.getTime())
      blockers.push('REQUEST_EXPIRED');
    if (input.latestRevision !== input.expectedRevision)
      blockers.push('TARGET_NO_LONGER_LATEST');
    if (!input.requesterEligible) blockers.push('REQUESTER_NO_LONGER_ELIGIBLE');
  }
  return {
    ready: blockers.length === 0,
    blockers,
    description: blockers.length
      ? blockers
          .map((blocker) => decisionBlockerDescriptions[blocker])
          .join(' ')
      : `This request is pending exactly one independent decision. Approving it appends published revision ${input.expectedRevision + 1} with the proposed attempt, score and feedback; rejecting it publishes nothing.`,
  };
}

/**
 * One stored amendment, as the service reads it. `requesterPersonId` and
 * `studentPersonId` are internal comparison inputs and are never emitted.
 */
export type AmendmentRecord = {
  id: string;
  gradeId: string;
  assignmentId: string;
  enrollmentId: string;
  personId: string;
  offeringId: string;
  expectedRevision: number;
  attemptId: string;
  attemptNumber: number | null;
  proposedScore: number;
  proposedFeedback: string;
  reason: string;
  status: string;
  requestedBy: string;
  requestedAt: Date;
  expiresAt: Date;
  decidedBy: string | null;
  decidedAt: Date | null;
  resultingRevision: number | null;
  version: number;
  requesterPersonId: string;
  latestRevision: number | null;
};

export type AmendmentViewContext = {
  /** SRS M07-05: the per-student data keys the sealed fields name. */
  keys: SubjectKeys;
  viewerUserId: string;
  viewerPersonId: string;
  now: Date;
  canApprove: boolean;
  canReject: boolean;
  requesterEligible: boolean;
};

/**
 * A request for a reader. Nothing here is inferred: the status, the payload and
 * the expiry are the committed ones, and the only account information emitted is
 * "was this me", never another account's identifier.
 */
export function presentAmendment(
  row: AmendmentRecord,
  context: AmendmentViewContext,
) {
  const independence = amendmentIndependence({
    requesterPersonId: row.requesterPersonId,
    studentPersonId: row.personId,
    approverPersonId: context.viewerPersonId,
  });
  const blockers = amendmentDecisionReadiness({
    status: row.status,
    version: row.version,
    expiresAt: row.expiresAt,
    now: context.now,
    latestRevision: row.latestRevision,
    expectedRevision: row.expectedRevision,
    requesterEligible: context.requesterEligible,
  });
  return {
    id: row.id,
    expectedRevision: row.expectedRevision,
    resultingRevision: row.resultingRevision,
    status: row.status,
    version: row.version,
    attemptId: row.attemptId,
    attemptNumber: row.attemptNumber,
    proposedScore: row.proposedScore,
    // Plain text, exactly as it was proposed. A reviewer reads the payload they
    // are being asked to approve, not a re-rendered version of it.
    proposedFeedback: openRecord(
      'grade-feedback',
      row.gradeId,
      row.proposedFeedback,
      context.keys,
    ),
    reason: openRecord(
      'amendment-reason',
      row.gradeId,
      row.reason,
      context.keys,
    ),
    requestedByMe: row.requestedBy === context.viewerUserId,
    decidedByMe: row.decidedBy === context.viewerUserId,
    requestedAt: row.requestedAt,
    expiresAt: row.expiresAt,
    decidedAt: row.decidedAt,
    expired:
      row.status === 'PENDING' &&
      context.now.getTime() > row.expiresAt.getTime(),
    canApprove:
      context.canApprove &&
      independence.length === 0 &&
      blockers.blockers.length === 0,
    canReject:
      context.canReject &&
      independence.length === 0 &&
      blockers.blockers.length === 0,
    blockers: blockers.blockers,
    independenceBlockers: independence,
    description: amendmentDescription(row, blockers, independence),
  };
}

function amendmentDescription(
  row: AmendmentRecord,
  blockers: AmendmentDecisionReadiness,
  independence: AmendmentIndependenceBlocker[],
) {
  if (row.status === 'APPROVED')
    return `Approved by an independent person. Published revision ${row.resultingRevision} now carries the proposed attempt, score and feedback, and every earlier revision remains readable.`;
  if (row.status === 'REJECTED')
    return 'Rejected. Nothing was published: the mark the student reads is unchanged and this request stays as the reasoned record of the rejection.';
  if (blockers.blockers.includes('REQUEST_EXPIRED'))
    return decisionBlockerDescriptions.REQUEST_EXPIRED;
  if (independence.length)
    return independence
      .map((blocker) => independenceBlockerDescriptions[blocker])
      .join(' ');
  if (blockers.blockers.length) return blockers.description;
  return blockers.description;
}

/** The immutable rule the requester and the reviewer both read. */
export const amendmentRequirement =
  'A correction is proposed by one eligible academic person and approved by a different, independent eligible person in the same offering. The proposal binds one exact published revision, one exact attempt, one exact score and one exact plain-text feedback body plus a reason, and nothing about it can be edited: a changed payload is a new request. Approval appends exactly the next immutable revision, keeps the frozen denominator, and writes its audit record in the same transaction. A teaching assistant can hold neither action, and a person cannot propose or approve a correction to their own record.';
