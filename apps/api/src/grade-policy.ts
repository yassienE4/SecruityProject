import { z } from 'zod';

/**
 * Grade-draft policy: validation plus the rules this slice owns.
 *
 * The shared lock/version contract is documented at
 * `docs/security/assignments-extensions-evidence.md` and implemented in
 * `apps/api/src/eligibility.ts`. In short: the `assignment` row is the one
 * serialization authority, and a draft is bound to the `eligibility_version` and
 * `max_score` that were read under it. There is no second lock and no stored
 * "stale" flag; see `docs/security/grade-drafts-evidence.md`.
 */

const identifier = z.uuid();

/**
 * Grades are their own reviewed resource kind. `privilegePermissionKind()` maps
 * every `grade.*` action to `'grade'`, so a grant on an `attempt`, `assignment`
 * or `learning` kind can never authorize drafting, and a grade grant authorizes
 * nothing else.
 */
export const GRADE_KIND = 'grade';

/**
 * A score is an integer in hundredths of a point of the assignment's own
 * maximum, so a mark is never a binary float. The upper bound matches the
 * reviewed assignment bound; the *effective* bound is the assignment's current
 * `max_score`, re-checked under the lock.
 *
 * The schema is deliberately **not** coercive. `z.coerce.number()` turns
 * `null`, `""` and `false` into `0`, which would silently turn an omitted or
 * malformed score into a real zero mark; a grade body must name a number.
 */
export const minimumDraftScore = 0;
export const maximumDraftScore = 10_000;

export const draftScoreSchema = z
  .number()
  .int()
  .min(minimumDraftScore)
  .max(maximumDraftScore);

/**
 * Feedback is plain text and is never normalised into markup.
 *
 * Hostile characters (`<`, `>`, `&`, quotes) are preserved exactly as typed, so a
 * reader sees the literal text and no renderer can promote it to HTML. Only
 * vertical-tab-free whitespace is allowed through; other C0 controls and DEL are
 * rejected rather than silently stripped, so a caller cannot smuggle a byte the
 * UI would render unpredictably. An empty string is legitimate: a score without
 * written feedback is a normal draft state.
 */
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f]/;
export const draftFeedbackSchema = z
  .string()
  .max(4000)
  .refine(
    (value) => !CONTROL_CHARACTERS.test(value),
    'Control characters are not allowed in feedback',
  );

/**
 * The eligibility revision and maximum score the author actually read and is
 * binding to. Sending them is not a convenience: it is the statement "this is
 * the state I saw", and a mismatch against the state read under the lock is a
 * `409` rather than a silent reinterpretation.
 */
const expectedEligibility = z.coerce.number().int().nonnegative();
const expectedMaximum = z.coerce.number().int().min(1).max(maximumDraftScore);

/**
 * Creating (or first saving) a draft. The exact attempt must be named by the
 * client — never re-derived from "the current best attempt" — because a
 * revalidation has to say which document it is asserting.
 */
export const gradeDraftCreateSchema = z
  .object({
    assignmentId: identifier,
    enrollmentId: identifier,
    attemptId: identifier,
    score: draftScoreSchema,
    feedback: draftFeedbackSchema.default(''),
    expectedEligibilityVersion: expectedEligibility,
    expectedMaximumScore: expectedMaximum,
  })
  .strict();

/**
 * Editing an existing draft is a whole-value replacement of the fields a marker
 * may change, always accompanied by the version and the bound revisions the
 * editor last saw. Identity, the grade container and the author are not
 * writable from the API.
 */
export const gradeDraftUpdateSchema = z
  .object({
    attemptId: identifier.optional(),
    score: draftScoreSchema.optional(),
    feedback: draftFeedbackSchema.optional(),
    expectedEligibilityVersion: expectedEligibility,
    expectedMaximumScore: expectedMaximum,
    expectedVersion: z.coerce.number().int().nonnegative(),
  })
  .strict()
  .refine(
    (value) =>
      value.attemptId !== undefined ||
      value.score !== undefined ||
      value.feedback !== undefined,
    'No change requested',
  );

/**
 * Reviewer sign-off over the exact stored draft. It carries the draft version and
 * the bound revisions it is signing, so a sign-off can never be attached to
 * content it did not see. This is not publication: publishing an immutable
 * revision is #19.
 */
export const gradeDraftConfirmSchema = z
  .object({
    expectedEligibilityVersion: expectedEligibility,
    expectedMaximumScore: expectedMaximum,
    expectedVersion: z.coerce.number().int().nonnegative(),
  })
  .strict();

/**
 * SRS M03-03 approval of one exact confirmed draft version. The version is the
 * whole statement: "this is the confirmed mark I reviewed".
 */
export const gradeDraftApproveSchema = z
  .object({
    expectedVersion: z.coerce.number().int().nonnegative(),
  })
  .strict();

export const gradeAssignmentQuerySchema = z
  .object({
    assignmentId: identifier.optional(),
    offeringId: identifier.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

/**
 * The exact pair a draft binds, as read under the assignment row lock. Both
 * halves matter: a maximum-score change with an unchanged revision still
 * invalidates range checks, and a revision change with an unchanged maximum still
 * invalidates the attempt selection.
 */
export type DraftBinding = {
  eligibilityVersion: number;
  maximumScore: number;
};

/**
 * Why a stored draft is stale, if it is. Derived, never stored: the two facts are
 * compared with the assignment's current values, so a draft cannot be marked
 * fresh by a write that did not go through the protocol.
 *
 * `REVISION_CHANGED` covers a newly eligible attempt, a scan verdict that moved
 * the selection, or a recorded/corrected extension. `MAXIMUM_CHANGED` is the
 * pre-publication denominator change.
 */
export type DraftStaleness =
  | null
  | 'REVISION_CHANGED'
  | 'MAXIMUM_CHANGED'
  | 'REVISION_AND_MAXIMUM_CHANGED';

/**
 * `current.eligibilityVersion` is the *student's floor*: the last revision at
 * which something concerning this student changed. A draft bound above it has
 * only been passed by events that belong to classmates.
 */
export function draftStaleness(
  stored: DraftBinding,
  current: DraftBinding,
): DraftStaleness {
  const revision = stored.eligibilityVersion < current.eligibilityVersion;
  const maximum = stored.maximumScore !== current.maximumScore;
  if (revision && maximum) return 'REVISION_AND_MAXIMUM_CHANGED';
  if (revision) return 'REVISION_CHANGED';
  if (maximum) return 'MAXIMUM_CHANGED';
  return null;
}

/**
 * Range checks are renewed against the *current* maximum whenever a draft is read
 * or written, so a score that was inside the range when it was authored cannot
 * stay apparently valid after the denominator shrank.
 */
export function draftScoreInRange(
  score: number,
  currentMaximum: number,
): boolean {
  return Number.isInteger(score) && score >= 0 && score <= currentMaximum;
}

/**
 * The reviewed reason a draft cannot be acted on. Fixed wording, so a UI cannot
 * invent a softer label: a stale or out-of-range draft is not "almost ready".
 */
export function staleDraftDescription(staleness: DraftStaleness) {
  switch (staleness) {
    case null:
      return 'Bound to the current eligibility revision and maximum score.';
    case 'REVISION_CHANGED':
      return 'Stale: the eligibility revision has changed since this draft was saved, so the attempt selection must be rechecked before this draft can be used.';
    case 'MAXIMUM_CHANGED':
      return 'Stale: the maximum score has changed since this draft was saved, so the score must be rechecked against the new maximum.';
    case 'REVISION_AND_MAXIMUM_CHANGED':
      return 'Stale: both the eligibility revision and the maximum score have changed since this draft was saved, so the attempt selection and the score range must be rechecked.';
  }
}
