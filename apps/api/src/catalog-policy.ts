import { z } from 'zod';

export const orgUnitKind = z.enum(['UNIVERSITY', 'FACULTY', 'DEPARTMENT']);
export const termStatus = z.enum(['PLANNED', 'ACTIVE', 'CLOSED']);
export const offeringStatus = z.enum(['DRAFT', 'OPEN', 'CLOSED', 'ARCHIVED']);
export const codeSchema = z
  .string()
  .trim()
  .regex(/^[A-Z0-9][A-Z0-9-]{0,31}$/);
export const nameSchema = z.string().trim().min(1).max(120);
export const versionSchema = z.coerce.number().int().nonnegative();

/**
 * Reviewed offering state machine. A term-specific delivery moves forward once
 * per step and an archived delivery is terminal; amendments are a separate
 * governed workflow, not a lifecycle transition.
 */
export const offeringTransitions = {
  DRAFT: ['OPEN'],
  OPEN: ['CLOSED'],
  CLOSED: ['ARCHIVED'],
  ARCHIVED: [],
} as const satisfies Record<string, readonly string[]>;

export type OfferingState = keyof typeof offeringTransitions;

export function offeringTransitionAllowed(from: string, to: string) {
  const allowed: readonly string[] | undefined =
    offeringTransitions[from as OfferingState];
  return allowed !== undefined && allowed.includes(to);
}

export const termTransitions = {
  PLANNED: ['ACTIVE'],
  ACTIVE: ['CLOSED'],
  CLOSED: [],
} as const satisfies Record<string, readonly string[]>;

export function termTransitionAllowed(from: string, to: string) {
  const allowed: readonly string[] | undefined =
    termTransitions[from as keyof typeof termTransitions];
  return allowed !== undefined && allowed.includes(to);
}

export function termStatusAction(from: string, to: string) {
  if (!termTransitionAllowed(from, to)) return null;
  return to === 'ACTIVE' ? 'term.activate' : 'term.close';
}

/**
 * Archived offerings are read-only. Field updates are further limited to a
 * draft: the section code is part of the delivery identity and is fixed once the
 * offering opens. A later ticket may add a separately governed amendment path
 * without loosening this rule.
 */
export function offeringMutationAllowed(
  status: string,
  mutation: 'update' | 'lifecycle',
) {
  if (status === 'ARCHIVED') return false;
  if (mutation === 'update') return status === 'DRAFT';
  return (
    offeringTransitionAllowed(status, 'OPEN') ||
    offeringTransitionAllowed(status, 'CLOSED') ||
    offeringTransitionAllowed(status, 'ARCHIVED')
  );
}

const identifier = z.uuid();

export const organizationCreateSchema = z
  .object({
    parentId: identifier.optional(),
    kind: orgUnitKind,
    code: codeSchema,
    name: nameSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.kind === 'UNIVERSITY' && value.parentId !== undefined)
      context.addIssue({
        code: 'custom',
        path: ['parentId'],
        message: 'The university root has no parent',
      });
    if (value.kind !== 'UNIVERSITY' && value.parentId === undefined)
      context.addIssue({
        code: 'custom',
        path: ['parentId'],
        message: 'Faculties and departments require a parent',
      });
  });

export const organizationUpdateSchema = z
  .object({
    name: nameSchema.optional(),
    parentId: identifier.nullable().optional(),
    expectedVersion: versionSchema,
  })
  .strict()
  .refine(
    (value) => value.name !== undefined || value.parentId !== undefined,
    'No change requested',
  );

export const termCreateSchema = z
  .object({
    code: codeSchema,
    name: nameSchema,
    startsAt: z.iso.datetime({ offset: true }),
    endsAt: z.iso.datetime({ offset: true }),
    timeZone: z.string().trim().min(1).max(64),
  })
  .strict();

export const termUpdateSchema = z
  .object({
    name: nameSchema.optional(),
    startsAt: z.iso.datetime({ offset: true }).optional(),
    endsAt: z.iso.datetime({ offset: true }).optional(),
    status: termStatus.optional(),
    expectedVersion: versionSchema,
  })
  .strict()
  .refine(
    (value) =>
      value.name !== undefined ||
      value.startsAt !== undefined ||
      value.endsAt !== undefined ||
      value.status !== undefined,
    'No change requested',
  );

export const courseCreateSchema = z
  .object({
    departmentId: identifier,
    code: codeSchema,
    title: z.string().trim().min(1).max(200),
    description: z.string().max(2000).optional(),
  })
  .strict();

export const courseUpdateSchema = z
  .object({
    departmentId: identifier.optional(),
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(2000).optional(),
    active: z.boolean().optional(),
    expectedVersion: versionSchema,
  })
  .strict()
  .refine(
    (value) =>
      value.departmentId !== undefined ||
      value.title !== undefined ||
      value.description !== undefined ||
      value.active !== undefined,
    'No change requested',
  );

export const offeringCreateSchema = z
  .object({
    courseId: identifier,
    termId: identifier,
    sectionCode: z
      .string()
      .trim()
      .regex(/^[A-Z0-9][A-Z0-9-]{0,15}$/),
  })
  .strict();

export const offeringUpdateSchema = z
  .object({
    sectionCode: z
      .string()
      .trim()
      .regex(/^[A-Z0-9][A-Z0-9-]{0,15}$/)
      .optional(),
    expectedVersion: versionSchema,
  })
  .strict()
  .refine((value) => value.sectionCode !== undefined, 'No change requested');

export const offeringLifecycleSchema = z
  .object({
    to: offeringStatus,
    expectedVersion: versionSchema,
  })
  .strict();

export const catalogQuerySchema = z
  .object({
    after: identifier.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(50),
  })
  .strict();
