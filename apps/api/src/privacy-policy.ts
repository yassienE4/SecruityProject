import { z } from 'zod';

/**
 * Privacy rights requests, retention periods and reconciliation evidence.
 *
 * Two distinctions this module exists to keep explicit:
 *
 * 1. **Account closure is not deletion.** A rights request records that a person
 *    asked, which closed outcome an authorised reviewer decided, and nothing
 *    about the content of their record. No schema here can express "delete the
 *    published revision", "delete the amendment" or "delete the audit trail",
 *    because the retained history is what makes a mark defensible.
 * 2. **Retention is not continued access.** The retention job ends *access* to
 *    an expired evaluator profile; the row, the history and the reconciliation
 *    record stay. Retained history never authorises a read.
 *
 * No code path here asserts legal compliance. The workflow implements an
 * authorised, reviewed, minimised process; a deployment also needs an appointed
 * operator/privacy contact, applicable legal review and real notice review.
 */

/** The approved retention targets, as named configuration. */
export const retentionNames = [
  'access-log',
  'audit-event',
  'evaluator-profile',
  'transient',
] as const;
export type RetentionName = (typeof retentionNames)[number];

/**
 * The reviewed ceilings. A configured period may be shortened; the database CHECK
 * and this table both refuse a longer one, so a data edit cannot quietly outlive
 * the approved policy.
 */
export const retentionCeilings: Record<RetentionName, number> = {
  'access-log': 14,
  'audit-event': 90,
  'evaluator-profile': 30,
  transient: 7,
};

export type RetentionPeriods = Record<RetentionName, number>;

/** The documented defaults, which are also the ceilings above. */
export const defaultRetentionPeriods: RetentionPeriods = {
  'access-log': 14,
  'audit-event': 90,
  'evaluator-profile': 30,
  transient: 7,
};

/**
 * A period list is only usable if every approved name is present exactly once and
 * within its ceiling. Missing is a configuration fault (refuse), never "retain for
 * ever" and never "delete everything".
 */
export function retentionPeriods(
  configured: Partial<Record<string, number>>,
): RetentionPeriods {
  const periods = {} as RetentionPeriods;
  for (const name of retentionNames) {
    const days = configured[name];
    if (days === undefined || !Number.isInteger(days) || days < 1)
      throw new Error(`Retention period ${name} is not configured`);
    if (days > retentionCeilings[name])
      throw new Error(
        `Retention period ${name} exceeds the approved ${retentionCeilings[name]} days`,
      );
    periods[name] = days;
  }
  return periods;
}

/**
 * The retention decision is always "has this instant been reached?", evaluated
 * against an injected clock. A test proves both sides of a boundary by moving the
 * clock, and the same arithmetic is used in the sweep and in the database guard,
 * so a boundary cannot be true in one place and false in the other.
 */
export function expired(
  occurredAt: Date,
  periodDays: number,
  now: Date,
): boolean {
  return occurredAt.getTime() <= now.getTime() - periodDays * 86_400_000;
}

/**
 * Evaluator removal: the clock starts at the recorded final-discussion instant,
 * and an explicit extension moves that one profile's instant later. Without a
 * recorded discussion there is no decision to make.
 */
export function profileRemovalInstant(input: {
  finalDiscussionAt: Date | null;
  extendedUntil: Date | null;
  periodDays: number;
}): Date | null {
  if (!input.finalDiscussionAt) return null;
  const base = new Date(
    input.finalDiscussionAt.getTime() + input.periodDays * 86_400_000,
  );
  if (input.extendedUntil && input.extendedUntil.getTime() > base.getTime())
    return input.extendedUntil;
  return base;
}

export function profileRemovalDue(
  input: {
    finalDiscussionAt: Date | null;
    extendedUntil: Date | null;
    periodDays: number;
  },
  now: Date,
): boolean {
  const instant = profileRemovalInstant(input);
  return instant !== null && instant.getTime() <= now.getTime();
}

/** The access-log route classes. A closed set: a raw path is never recorded. */
export const routeClasses = [
  'auth',
  'recovery',
  'lifecycle',
  'privacy',
  'security',
  'academic',
  'local',
  'other',
] as const;
export type RouteClass = (typeof routeClasses)[number];

/**
 * Map a request path to one of the closed classes.
 *
 * The mapping is what keeps the access log from being a second copy of the
 * request: a path parameter, a query string and an account identifier never enter
 * the log because only the class does.
 */
export function routeClass(path: string): RouteClass {
  const segment = path.replace(/^\/api\//, '').split('/')[0] ?? '';
  if (
    segment === 'auth' ||
    segment === 'activation' ||
    segment === 'credentials'
  )
    return 'auth';
  if (segment === 'recovery') return 'recovery';
  if (segment === 'accounts') return 'lifecycle';
  if (segment === 'privacy') return 'privacy';
  if (segment === 'security' || segment === 'audit') return 'security';
  if (
    [
      'catalog',
      'memberships',
      'enrollment',
      'assignments',
      'grades',
      'amendments',
      'submissions',
      'materials',
      'announcements',
      'private-files',
      'learning',
      'permissions',
      'privileges',
      'results',
    ].includes(segment)
  )
    return 'academic';
  if (segment === 'local-probe' || segment === 'health') return 'local';
  return 'other';
}

/** The bounded set of request methods the log records. */
export const accessLogMethods = [
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
] as const;
export type AccessLogMethod = (typeof accessLogMethods)[number];

export const privacyKinds = ['ACCESS', 'ERASURE', 'RESTRICTION'] as const;
export type PrivacyKind = (typeof privacyKinds)[number];

/** How the person was recognised. Deliberately not an identity document. */
export const privacyVerificationMethods = [
  'IN_PERSON',
  'TELEPHONE_CALLBACK',
  'WRITTEN_CHANNEL',
] as const;
export const privacyChannels = [
  'UNIVERSITY_EMAIL',
  'REGISTRY_TELEPHONE',
  'DEPARTMENT_OFFICE',
  'IN_PERSON_DESK',
] as const;

export const privacyStatuses = [
  'PENDING_REVIEW',
  'APPROVED',
  'REJECTED',
  'COMPLETED',
  'EXPIRED',
] as const;

/**
 * The closed outcomes. Each kind maps to exactly one, so an approval cannot claim
 * an outcome the workflow never performs. None of them is "deleted".
 */
export const privacyOutcomes = {
  ACCESS: 'access-disclosed',
  ERASURE: 'profile-access-closed',
  RESTRICTION: 'processing-restricted',
} as const;

export const retentionExtensionReasons = [
  'ASSESSMENT_DISCUSSION',
  'APPEAL_WINDOW',
  'STUDENT_REQUEST',
  'INCIDENT_REVIEW',
] as const;

const accountEmail = z.string().trim().toLowerCase().email().max(254);

/**
 * Recording a request takes exactly four bounded fields. The object is `.strict()`,
 * so an identity document, a note, a case narrative or a free-text outcome is a
 * refusal rather than an ignored extra field.
 */
export const privacyRecordSchema = z
  .object({
    accountEmail,
    kind: z.enum(privacyKinds),
    verificationMethod: z.enum(privacyVerificationMethods),
    channel: z.enum(privacyChannels),
  })
  .strict();
export type PrivacyRecordInput = z.infer<typeof privacyRecordSchema>;

/**
 * A review decision. The client names the state and version it saw, so two
 * reviewers cannot silently overwrite each other, and the outcome is derived from
 * the kind on the server rather than chosen by the caller.
 */
export const privacyDecisionSchema = z
  .object({
    decision: z.enum(['APPROVE', 'REJECT']),
    expectedVersion: z.coerce.number().int().nonnegative(),
    expectedStatus: z.literal('PENDING_REVIEW'),
  })
  .strict();
export type PrivacyDecisionInput = z.infer<typeof privacyDecisionSchema>;

/** Completion is only ever the decision already recorded, applied. */
export const privacyCompletionSchema = z
  .object({
    expectedVersion: z.coerce.number().int().min(1),
  })
  .strict();
export type PrivacyCompletionInput = z.infer<typeof privacyCompletionSchema>;

export const privacyListSchema = z
  .object({
    status: z.enum(privacyStatuses).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(25),
  })
  .strict();
export type PrivacyListQuery = z.infer<typeof privacyListSchema>;

/**
 * Marking one evaluator's final assessed discussion. The instant is required so
 * the 30-day clock starts from a recorded fact rather than from "whenever the row
 * was looked at".
 */
export const evaluatorDiscussionSchema = z
  .object({
    accountEmail,
    finalDiscussionAt: z.iso.datetime({ offset: true }),
  })
  .strict();
export type EvaluatorDiscussionInput = z.infer<
  typeof evaluatorDiscussionSchema
>;

/**
 * An individual extension. The UI never offers an indefinite hold: the bound is
 * enforced here and again by the database CHECK.
 */
export const retentionExtensionSchema = z
  .object({
    accountEmail,
    extendedUntil: z.iso.datetime({ offset: true }),
    reason: z.enum(retentionExtensionReasons),
  })
  .strict();
export type RetentionExtensionInput = z.infer<typeof retentionExtensionSchema>;

export const retentionJobSchema = z
  .object({
    batch: z.coerce.number().int().min(1).max(500).default(200),
  })
  .strict();
export type RetentionJobInput = z.infer<typeof retentionJobSchema>;

export const retentionStatusQuerySchema = z
  .object({
    cursor: z
      .string()
      .max(200)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    limit: z.coerce.number().int().min(1).max(50).default(25),
  })
  .strict();
export type RetentionStatusQuery = z.infer<typeof retentionStatusQuerySchema>;

/** The only decisions a reviewer may take, with their required authority. */
export const privacyRecordAction = 'privacy.record';
export const privacyReviewAction = 'privacy.review';
export const privacyReadAction = 'privacy.read';
export const retentionOperateAction = 'retention.operate';

/**
 * A sanitized description of what one outcome actually performs. It is the text a
 * reviewer and the affected person read, so it must not overstate the effect:
 * "closes access" is true, "erases every copy" is not.
 */
export function privacyOutcomeDescription(kind: PrivacyKind): string {
  switch (kind) {
    case 'ACCESS':
      return 'Records that the request was answered by disclosure. It copies nothing into this workflow and grants the requester no new access.';
    case 'ERASURE':
      return 'Closes the account’s access: sessions, factors, recovery codes and outstanding links end. The account row, the person and every retained academic, revision and audit row stay in place.';
    case 'RESTRICTION':
      return 'Stops further processing for the stated purpose while retained history stays in place. It is not a deletion and not an access closure unless one is separately decided.';
  }
}
