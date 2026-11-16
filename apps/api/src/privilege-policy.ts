import { z } from 'zod';

export const privilegeRoles = {
  instructor: 'ACADEMIC',
  teaching_assistant: 'ACADEMIC',
  course_coordinator: 'ACADEMIC',
  academic_manager: 'ACADEMIC',
  content_officer: 'ACADEMIC',
  registrar: 'SECURITY',
  student_support: 'SECURITY',
  security_officer: 'SECURITY',
  auditor: 'SECURITY',
  designated_authority: 'SECURITY',
  platform_administrator: 'PLATFORM',
} as const;
export const authorityRoles = {
  ACADEMIC: 'academic_manager',
  SECURITY: 'security_officer',
  PLATFORM: 'platform_administrator',
} as const;
export type PrivilegeFamily = keyof typeof authorityRoles;
export function privilegePermissionKind(action: string) {
  // Every submission-attempt action — receipt, own history, staff inspection and
  // the byte download — projects to the one `attempt` resource kind. The catalog
  // therefore cannot mint a grant whose kind the attempt predicates do not read,
  // which is the mismatch a separately derived kind would create.
  if (
    action === 'submission.download' ||
    action === 'attempt.upload' ||
    action === 'attempt.read' ||
    action === 'marking.read'
  )
    return 'attempt';
  if (action.startsWith('grade.')) return 'grade';
  // Amendment request/decision acts on a published grade and is read by the same
  // `grade` resource-kind predicates, so it projects to that kind rather than
  // falling through to `governance`. A grant minted here therefore cannot be read
  // by any predicate that expects a governance action, and vice versa.
  if (action.startsWith('amendment.')) return 'grade';
  // Reporting is its own reviewed kind. A report grant is read only by the report
  // predicates, so an `aggregate`, `identifiable` or `export` grant cannot be
  // satisfied by a governance/grade/attempt grant that was authorized for a
  // different purpose — and vice versa.
  if (action.startsWith('report.')) return 'report';
  // Match the authoring predicates used by the learning-resource services.
  // A governed instructor grant must be usable without a fixture-only grant.
  if (action.startsWith('material.')) return 'material';
  if (action.startsWith('announcement.')) return 'announcement';
  if (action === 'learning.read') return 'learning';
  if (/^(organization|catalog|term|offering)\./.test(action)) return 'catalog';
  if (/^(enrollment|teaching)\./.test(action)) return 'membership';
  if (/^(assignment|extension)\./.test(action)) return 'assignment';
  return 'governance';
}
export const privilegeScope = z.enum(['UNIVERSITY', 'ORG_UNIT', 'OFFERING']);
export const privilegeRequestSchema = z
  .object({
    targetUserId: z.uuid(),
    roleCode: z.enum(
      Object.keys(privilegeRoles) as [
        keyof typeof privilegeRoles,
        ...Array<keyof typeof privilegeRoles>,
      ],
    ),
    scopeType: privilegeScope,
    scopeId: z.union([z.uuid(), z.literal('')]),
    expiresAt: z.iso.datetime({ offset: true }),
    policyVersion: z.coerce.number().int().positive(),
  })
  .strict()
  .refine((value) =>
    value.scopeType === 'UNIVERSITY'
      ? value.scopeId === ''
      : value.scopeId !== '',
  );
export type PrivilegePayload = z.infer<typeof privilegeRequestSchema>;
export const privilegeDecisionSchema = z
  .object({
    decision: z.enum(['APPROVE', 'DENY']),
    expectedVersion: z.coerce.number().int().nonnegative(),
    policyVersion: z.coerce.number().int().positive(),
  })
  .strict();
