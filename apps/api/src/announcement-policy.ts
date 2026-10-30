import { z } from 'zod';

const identifier = z.uuid();

/**
 * Reviewed announcement lifecycle. An announcement is authored as a draft, then
 * published once, then retired once. Retirement is terminal: it withdraws the
 * announcement from readers but keeps the row (and its audit history) intact.
 * There is no delete path.
 */
export const announcementStates = ['DRAFT', 'PUBLISHED', 'RETIRED'] as const;

export const announcementTransitions = {
  DRAFT: ['PUBLISHED'],
  PUBLISHED: ['RETIRED'],
  RETIRED: [],
} as const satisfies Record<string, readonly string[]>;

export type AnnouncementState = keyof typeof announcementTransitions;

export function announcementTransitionAllowed(from: string, to: string) {
  const allowed: readonly string[] | undefined =
    announcementTransitions[from as AnnouncementState];
  return allowed !== undefined && allowed.includes(to);
}

/**
 * Plain text only, and deliberately never normalised into markup. Hostile
 * characters (`<`, `>`, `&`, quotes) are kept exactly as the author typed them
 * so the reader sees the literal text and no renderer can promote it to HTML.
 * Only vertical tab-free whitespace is allowed through; other C0 controls and
 * DEL are rejected rather than silently stripped, so a caller cannot smuggle a
 * byte the UI would render unpredictably.
 */
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const printabler = z
  .string()
  .trim()
  .refine((value) => !CONTROL_CHARACTERS.test(value), 'Control characters');

export const announcementTitleSchema = printabler.pipe(
  z.string().min(1).max(200),
);
export const announcementBodySchema = printabler.pipe(
  z.string().min(1).max(4000),
);

export const announcementCreateSchema = z
  .object({
    offeringId: identifier,
    title: announcementTitleSchema,
    body: announcementBodySchema,
  })
  .strict();

export const announcementUpdateSchema = z
  .object({
    title: announcementTitleSchema.optional(),
    body: announcementBodySchema.optional(),
    expectedVersion: z.coerce.number().int().nonnegative(),
  })
  .strict()
  .refine(
    (value) => value.title !== undefined || value.body !== undefined,
    'No change requested',
  );

export const announcementTransitionSchema = z
  .object({ expectedVersion: z.coerce.number().int().nonnegative() })
  .strict();

export const announcementRetireSchema = announcementTransitionSchema;

/**
 * Reader listing. A cursor is opaque to the client; `offeringId` narrows within
 * what the caller may already read and can never widen it. No ordering or
 * filtering field is accepted, so a caller cannot ask for another scope.
 */
export const announcementListQuerySchema = z
  .object({
    offeringId: identifier.optional(),
    after: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

/**
 * Author listing. Same shape, but authors additionally see their own drafts, so
 * the reader list and the author list are separate routes rather than one route
 * with a mode flag.
 */
export const announcementManageQuerySchema = z
  .object({
    offeringId: identifier.optional(),
    after: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(25).default(25),
  })
  .strict();

export type AnnouncementCursor = { publishedAt: string; id: string };

const CURSOR_VERSION = 'v1';
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * The cursor carries only the position of the last row already authorized for
 * this caller: its publication instant and identifier. It carries no scope, no
 * filter and no identity, so it cannot be edited into a request for another
 * offering. A tampered or non-canonical cursor is rejected rather than repaired.
 */
export function encodeAnnouncementCursor(cursor: AnnouncementCursor) {
  return Buffer.from(
    [CURSOR_VERSION, cursor.publishedAt, cursor.id].join('|'),
    'utf8',
  ).toString('base64url');
}

export function decodeAnnouncementCursor(value: string) {
  if (!value || value.length > 200 || !/^[A-Za-z0-9_-]+$/.test(value))
    return null;
  const decoded = Buffer.from(value, 'base64url').toString('utf8');
  if (Buffer.from(decoded, 'utf8').toString('base64url') !== value) return null;
  const parts = decoded.split('|');
  if (parts.length !== 3) return null;
  const [version, publishedAt, id] = parts as [string, string, string];
  if (version !== CURSOR_VERSION) return null;
  if (!ISO_INSTANT.test(publishedAt) || !identifier.safeParse(id).success)
    return null;
  if (Number.isNaN(Date.parse(publishedAt))) return null;
  return { publishedAt, id };
}
