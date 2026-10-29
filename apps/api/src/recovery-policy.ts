import { z } from 'zod';

/**
 * Assisted recovery metadata. These are the only descriptors an officer may
 * record: which pre-established channel was used and how the person was
 * recognised. There is deliberately no field for identity documents, case
 * notes or free text (B09 / P08).
 */
export const recoveryVerificationMethods = [
  'IN_PERSON',
  'TELEPHONE_CALLBACK',
  'WRITTEN_CHANNEL',
] as const;
export const recoveryChannels = [
  'UNIVERSITY_EMAIL',
  'REGISTRY_TELEPHONE',
  'DEPARTMENT_OFFICE',
  'IN_PERSON_DESK',
] as const;
export const lifecycleReasons = [
  'ACADEMIC_OFFENCE',
  'SECURITY_INCIDENT',
  'USER_REQUEST',
  'STUDENT_WITHDRAWAL',
  'STAFF_DEPARTURE',
] as const;
export const lifecycleStatuses = [
  'INVITED',
  'ACTIVE',
  'SUSPENDED',
  'RECOVERY_HOLD',
  // Accepted so that targeting an already-closed account reaches the service's
  // uniform denial instead of a distinguishable validation error.
  'CLOSED',
] as const;

const accountEmail = z.string().trim().toLowerCase().email().max(254);

export const recoveryRecordSchema = z
  .object({
    accountEmail,
    verificationMethod: z.enum(recoveryVerificationMethods),
    channel: z.enum(recoveryChannels),
  })
  .strict();
export type RecoveryRecordInput = z.infer<typeof recoveryRecordSchema>;

export const recoveryDecisionSchema = z
  .object({
    decision: z.enum(['APPROVE', 'REJECT']),
    expectedVersion: z.coerce.number().int().nonnegative(),
    expectedStatus: z.enum(['PENDING_APPROVAL', 'HELD']),
  })
  .strict();
export type RecoveryDecisionInput = z.infer<typeof recoveryDecisionSchema>;

/**
 * A purpose-bound bearer token plus the password it will set. Used by recovery
 * completion and credential reset; the two endpoints differ only in which
 * `action_token.purpose` they will accept.
 */
export const tokenAndPasswordSchema = z
  .object({
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    password: z.string().max(512),
  })
  .strict();

export const lifecycleSchema = z
  .object({
    accountEmail,
    reason: z.enum(lifecycleReasons),
    expectedStatus: z.enum(lifecycleStatuses),
  })
  .strict();
export type LifecycleInput = z.infer<typeof lifecycleSchema>;

export const signOutEverywhereSchema = z.object({}).strict();
