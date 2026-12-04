import { z } from 'zod';
import {
  draftScoreInRange,
  draftStaleness,
  type DraftBinding,
} from './grade-policy';

/**
 * Publication policy: validation plus the rules this slice owns.
 *
 * Publication is the point at which a draft stops being authored state and
 * becomes an irreversible result the student can see. The rules are therefore
 * collected here, as pure functions over facts that were read *under the shared
 * assignment row lock*, so the service cannot quietly re-derive them and the unit
 * seam can exercise them without a database.
 *
 * The shape of the guarantee:
 *
 * 1. **Every condition is checked, none is optional.** A result is released only
 *    when the student's own effective deadline has passed, no relevant *timely*
 *    attempt still has an unresolved scan, the named attempt is still the one the
 *    selection rule chooses, and the draft's stored revision and denominator are
 *    still the assignment's current ones. Each failure has its own fixed reason,
 *    so a UI cannot invent a softer label and a caller can fix the real cause.
 * 2. **The denominator freezes at the first publication and never moves.** The
 *    published row records the maximum it was marked out of, and the assignment
 *    guard refuses any later maximum change, so an old mark can never be
 *    re-scaled into a new one.
 * 3. **A published result is a revision, never an overwrite.** This slice writes
 *    revision 1 only; the database refuses an update, a delete and any later
 *    revision, and revision history is read back rather than mutated.
 */

const identifier = z.uuid();

/**
 * Publishing names the exact draft state the instructor saw: the draft version,
 * the eligibility revision and the maximum score. Sending them is the statement
 * "this is what I am releasing"; a mismatch against the state read under the lock
 * is a `409`, never a silent release of something else.
 *
 * There is deliberately no field for the score, the attempt, the student, the
 * feedback or the publication instant. The published value is the stored draft's,
 * and the instant is the server's.
 */
export const gradePublishSchema = z
  .object({
    expectedEligibilityVersion: z.coerce.number().int().nonnegative(),
    expectedMaximumScore: z.coerce.number().int().min(1).max(10_000),
    expectedVersion: z.coerce.number().int().nonnegative(),
  })
  .strict();

/** The caller's own released results. Bounded, and ordered by publication. */
export const gradeResultQuerySchema = z
  .object({
    assignmentId: identifier.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

/**
 * Why a result cannot be released yet. Fixed codes with fixed wording, so the
 * reason a marker reads is the reason the server decided.
 */
export type PublicationBlocker =
  | 'ALREADY_PUBLISHED'
  | 'NO_DRAFT'
  | 'DRAFT_NOT_CONFIRMED'
  | 'DRAFT_NOT_APPROVED'
  | 'STALE_ELIGIBILITY_REVISION'
  | 'STALE_MAXIMUM_SCORE'
  | 'SCORE_OUTSIDE_MAXIMUM'
  | 'NO_ELIGIBLE_ATTEMPT'
  | 'DRAFT_ATTEMPT_NOT_SELECTED'
  | 'EFFECTIVE_DEADLINE_NOT_PASSED'
  | 'PUBLICATION_HELD';

export type PublicationReadiness = {
  ready: boolean;
  blockers: PublicationBlocker[];
  description: string;
};

const blockerDescriptions: Record<PublicationBlocker, string> = {
  ALREADY_PUBLISHED:
    'A result has already been published for this student on this assignment. A published result is immutable; a correction requires the separate approved amendment flow.',
  NO_DRAFT:
    'There is no grade draft for this student on this assignment, so there is nothing to publish.',
  DRAFT_NOT_CONFIRMED:
    'The grade draft has no reviewer sign-off. Publication releases a mark, so it requires the confirmed draft and not merely an authored one.',
  DRAFT_NOT_APPROVED:
    'The confirmed draft has not been approved. An academic manager or course coordinator who is not the student, the marker or the confirmer must approve the exact confirmed mark before it is released.',
  STALE_ELIGIBILITY_REVISION:
    'The eligibility revision changed after this draft was saved. Recheck the attempt selection and revalidate the draft before publishing.',
  STALE_MAXIMUM_SCORE:
    'The maximum score changed after this draft was saved. Revalidate the score against the current maximum before publishing.',
  SCORE_OUTSIDE_MAXIMUM:
    'The draft score is outside the current maximum score, so it cannot be released as it stands.',
  NO_ELIGIBLE_ATTEMPT:
    'No timely clean attempt is currently selected for this student, so there is no assessed work to release.',
  DRAFT_ATTEMPT_NOT_SELECTED:
    'The attempt this draft names is no longer the selected attempt for this student. Publication never silently rebinds to a different attempt.',
  EFFECTIVE_DEADLINE_NOT_PASSED:
    "This student's effective deadline has not passed yet. A result cannot be released while the student may still legitimately submit.",
  PUBLICATION_HELD:
    'A relevant timely submission attempt still has an unresolved scan. Publication waits until every timely attempt is decided; a pending scan is never skipped.',
};

/**
 * The single readiness decision.
 *
 * `now` is passed in rather than read, so the deadline rule is exercised against
 * an explicit instant instead of the wall clock and so a caller cannot
 * accidentally compare against a value read before the lock.
 */
export function publicationReadiness(input: {
  now: Date;
  effectiveDeadline: Date;
  alreadyPublished: boolean;
  draft: {
    binding: DraftBinding;
    attemptId: string;
    score: number;
    confirmedAt: Date | null;
    approvedAt: Date | null;
  } | null;
  current: DraftBinding;
  eligibleAttemptId: string | null;
  publicationHeld: boolean;
}): PublicationReadiness {
  const blockers: PublicationBlocker[] = [];
  if (input.alreadyPublished) blockers.push('ALREADY_PUBLISHED');
  if (!input.draft) {
    blockers.push('NO_DRAFT');
  } else {
    if (input.draft.confirmedAt === null) blockers.push('DRAFT_NOT_CONFIRMED');
    else if (input.draft.approvedAt === null)
      blockers.push('DRAFT_NOT_APPROVED');
    const staleness = draftStaleness(input.draft.binding, input.current);
    if (
      staleness === 'REVISION_CHANGED' ||
      staleness === 'REVISION_AND_MAXIMUM_CHANGED'
    )
      blockers.push('STALE_ELIGIBILITY_REVISION');
    if (
      staleness === 'MAXIMUM_CHANGED' ||
      staleness === 'REVISION_AND_MAXIMUM_CHANGED'
    )
      blockers.push('STALE_MAXIMUM_SCORE');
    if (!draftScoreInRange(input.draft.score, input.current.maximumScore))
      blockers.push('SCORE_OUTSIDE_MAXIMUM');
    if (input.eligibleAttemptId === null) blockers.push('NO_ELIGIBLE_ATTEMPT');
    else if (input.eligibleAttemptId !== input.draft.attemptId)
      blockers.push('DRAFT_ATTEMPT_NOT_SELECTED');
  }
  // Deadline and hold are assignment-level facts, so they are reported even when
  // the draft is the immediate problem: a marker needs the whole picture.
  if (input.now.getTime() <= input.effectiveDeadline.getTime())
    blockers.push('EFFECTIVE_DEADLINE_NOT_PASSED');
  if (input.publicationHeld) blockers.push('PUBLICATION_HELD');

  return {
    ready: blockers.length === 0,
    blockers,
    description: blockers.length
      ? blockers.map((blocker) => blockerDescriptions[blocker]).join(' ')
      : 'Every publication condition is met: the effective deadline has passed, every timely attempt is decided, and this confirmed and independently approved draft is still bound to the selected attempt, the current eligibility revision and the frozen maximum.',
  };
}

/**
 * The student-facing meaning of a published result. Fixed wording, deliberately
 * excluding anything about drafts, markers or internal revision numbers: a
 * student is told what their released mark is and that it is final for this
 * slice, not how the sausage was made.
 */
export function publishedResultDescription(input: {
  revision: number;
  maximumScore: number;
}) {
  return input.revision === 1
    ? `This is your published result out of ${input.maximumScore}. It is final: an ordinary deadline or maximum-score change cannot reinterpret it, and a correction requires the separate approved amendment process.`
    : `This is published revision ${input.revision} of your result out of ${input.maximumScore}. Earlier revisions remain part of the record.`;
}
