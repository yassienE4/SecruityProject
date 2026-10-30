import { z } from 'zod';

/**
 * Membership administration is a narrowing/widening pair with different state
 * rules. Adding a student to a delivery that has not opened would grant access
 * to a delivery nobody may yet read, so enrollment starts once it opens.
 * Staffing a draft is ordinary planning, so teaching assignment starts at
 * draft. Removal only ever narrows access, so it is allowed for a closed
 * delivery; an archived delivery is a closed historical record, so it accepts no
 * membership change at all — withdrawing somebody from it would rewrite who took
 * part in a completed term. Corrections there belong to the amendment path this
 * slice does not provide.
 */
export const enrollmentWritableStates = ['OPEN', 'CLOSED'] as const;
export const teachingWritableStates = ['DRAFT', 'OPEN', 'CLOSED'] as const;
// Removal is a narrowing change, so every live delivery state accepts it; only
// the archived historical record does not.
export const removalWritableStates = ['DRAFT', 'OPEN', 'CLOSED'] as const;

export type MembershipMutation = 'enroll' | 'withdraw' | 'assign' | 'revoke';

export function membershipMutationAllowed(
  offeringStatus: string,
  mutation: MembershipMutation,
) {
  // An archived delivery is a closed historical record and accepts no membership
  // change at all. Unknown states fail closed rather than defaulting to removal.
  if (offeringStatus === 'ARCHIVED') return false;
  const allowed: readonly string[] =
    mutation === 'enroll'
      ? enrollmentWritableStates
      : mutation === 'assign'
        ? teachingWritableStates
        : removalWritableStates;
  return allowed.includes(offeringStatus);
}

/**
 * A duty names the reviewed staff role the person must already hold. The
 * assignment endpoint never creates the role or its scope, so picking a duty is
 * not a way to acquire teaching authority. Keeping the mapping finite also
 * keeps both sides of the relationship in step with `permission-catalog.ts`.
 */
export const dutyRoles = {
  INSTRUCTOR: 'instructor',
  TEACHING_ASSISTANT: 'teaching_assistant',
  COORDINATOR: 'course_coordinator',
} as const;

export type TeachingDuty = keyof typeof dutyRoles;

export const teachingDuty = z.enum(
  Object.keys(dutyRoles) as [TeachingDuty, ...TeachingDuty[]],
);

/**
 * Exact, canonical email only. The lookup behind it matches one full address and
 * returns at most one account, so the form cannot be used as a directory: there
 * is no prefix, fragment or wildcard path, and the schema refuses one.
 */
export const membershipEmail = z.string().trim().toLowerCase().email().max(254);

export const versionSchema = z.coerce.number().int().nonnegative();

export const enrollSchema = z.object({ email: membershipEmail }).strict();

export const withdrawSchema = z
  .object({ expectedVersion: versionSchema })
  .strict();

export const assignTeachingSchema = z
  .object({ email: membershipEmail, duty: teachingDuty })
  .strict();

export const revokeTeachingSchema = z
  .object({ expectedVersion: versionSchema })
  .strict();

/**
 * Per-actor budget for exact-address lookups. It bounds brute-force probing of
 * the account namespace through the membership form; the window is short and
 * generous enough for real roster work but far below what systematic scanning
 * would need.
 */
export const lookupBudget = { window: '15 minutes', attempts: 300 } as const;
