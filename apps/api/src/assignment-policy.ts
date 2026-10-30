import { z } from 'zod';

const identifier = z.uuid();

/**
 * Assignment and extension policy: validation plus the rules this slice owns.
 *
 * The shared lock/version contract is documented at
 * `docs/security/assignments-extensions-evidence.md`. In short: the `assignment`
 * row is the one serialization authority. Anything that can change whether a
 * submission was timely, or which result is current, takes
 * `SELECT ... FROM assignment WHERE id = $1 FOR UPDATE` in its transaction,
 * reads `eligibility_version`, `results_published_at` and `max_score`, writes,
 * and then advances `eligibility_version`. There is no second lock table and no
 * per-ticket private lock.
 */

/**
 * Score bounds are integer-exact. A grade denominator is never a binary float,
 * so 0.1 + 0.2 style drift cannot change a mark or a range check. The upper bound
 * keeps the value inside what the later grade slices can safely range-check.
 */
export const minimumScore = 1;
export const maximumScore = 10_000;

/** A deadline is an absolute instant; the display zone is separate metadata. */
export const deadlineSchema = z.iso.datetime({ offset: true });

/**
 * The rendering zone must be a real IANA zone, not a fixed offset and not an
 * abbreviation. `Intl.DateTimeFormat` is the authority, so the API and the
 * browser agree on what "explicit timezone" means; the database re-checks
 * against `pg_timezone_names`.
 */
export function isIanaTimeZone(value: string) {
  if (value.length === 0 || value.length > 64) return false;
  // Reject fixed numeric offsets (`+02:00`) and `UTC+2`-style strings: they are
  // not IANA zone identifiers even though some formatters accept their spelling.
  if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const timeZoneSchema = z
  .string()
  .trim()
  .max(64)
  .refine(isIanaTimeZone, 'Unknown IANA time zone');

export const assignmentTitleSchema = z.string().trim().min(1).max(200);
export const assignmentInstructionsSchema = z.string().max(8000);
export const maxScoreSchema = z.coerce
  .number()
  .int()
  .min(minimumScore)
  .max(maximumScore);

export const assignmentCreateSchema = z
  .object({
    offeringId: identifier,
    title: assignmentTitleSchema,
    instructions: assignmentInstructionsSchema.optional(),
    dueAt: deadlineSchema,
    dueTimeZone: timeZoneSchema,
    maxScore: maxScoreSchema,
  })
  .strict();

/**
 * Edits are whole-value replacements of the fields that may change, always
 * accompanied by the `expectedVersion` the editor last saw. Nothing about the
 * offering, identity or publication marker is writable from the API.
 */
export const assignmentUpdateSchema = z
  .object({
    title: assignmentTitleSchema.optional(),
    instructions: assignmentInstructionsSchema.optional(),
    dueAt: deadlineSchema.optional(),
    dueTimeZone: timeZoneSchema.optional(),
    maxScore: maxScoreSchema.optional(),
    expectedVersion: z.coerce.number().int().nonnegative(),
  })
  .strict()
  .refine(
    (value) =>
      value.title !== undefined ||
      value.instructions !== undefined ||
      value.dueAt !== undefined ||
      value.dueTimeZone !== undefined ||
      value.maxScore !== undefined,
    'No change requested',
  );

export const extensionCreateSchema = z
  .object({
    enrollmentId: identifier,
    newDueAt: deadlineSchema,
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

export const extensionUpdateSchema = z
  .object({
    newDueAt: deadlineSchema,
    reason: z.string().trim().min(1).max(500),
    expectedVersion: z.coerce.number().int().nonnegative(),
  })
  .strict();

export const assignmentQuerySchema = z
  .object({
    offeringId: identifier.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(50),
  })
  .strict();

export const managedAssignmentQuerySchema = assignmentQuerySchema;

/**
 * Offering lifecycle and the assignment mutations this slice supports. A draft
 * delivery is still being planned, so assignments are authored there and once
 * it opens; a closed delivery keeps its published commitments readable but stops
 * accepting ordinary edits, and an archived delivery is a historical record that
 * accepts none. Publication-time and amendment paths are separate, later flows.
 */
export function assignmentMutationAllowed(
  offeringStatus: string,
  mutation: 'create' | 'edit' | 'extend',
) {
  if (offeringStatus === 'ARCHIVED') return false;
  if (mutation === 'create')
    return offeringStatus === 'DRAFT' || offeringStatus === 'OPEN';
  return offeringStatus === 'DRAFT' || offeringStatus === 'OPEN';
}

/**
 * What may still change after the first publication marker exists. The maximum
 * score is frozen permanently; the deadline is frozen for ordinary edits because
 * moving it would reinterpret an already-published result. Only a later,
 * independently approved amendment/reassessment flow may touch either.
 */
export function postPublicationEditAllowed(
  mutation: 'maximum' | 'deadline' | 'title',
) {
  return mutation === 'title';
}

export type EligibilityLockInput = {
  assignmentId: string;
};

/**
 * The publication marker check, expressed once so #19 activates it by setting
 * the column rather than by rewriting this slice's guards.
 */
export function maximumFrozen(resultsPublishedAt: Date | null | undefined) {
  return resultsPublishedAt !== null && resultsPublishedAt !== undefined;
}

export function deadlineFrozen(resultsPublishedAt: Date | null | undefined) {
  return resultsPublishedAt !== null && resultsPublishedAt !== undefined;
}

/**
 * The student's effective deadline: their own extension if one exists, else the
 * assignment deadline. Exactly one student's row participates, so the answer can
 * never widen to the offering.
 */
export function effectiveDeadline(
  assignmentDueAt: Date,
  extension: { newDueAt: Date } | null | undefined,
) {
  return extension ? extension.newDueAt : assignmentDueAt;
}

/**
 * Explicit-zone rendering of a UTC instant. The instant stays UTC everywhere it
 * is stored or compared; this is the only place a local-looking string is
 * produced, and the zone name is always included so a reader can never mistake
 * it for server-local time or an implicit browser default.
 */
export function formatInstant(instant: Date, timeZone: string) {
  return new Intl.DateTimeFormat('en-GB', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone,
    timeZoneName: 'short',
  }).format(instant);
}
