import { z } from 'zod';

const identifier = z.uuid();

/**
 * Reviewed material lifecycle. A material is created as a draft over one already
 * scanned receipt, published once, then retired once. Retirement is terminal: it
 * withdraws the material from readers but keeps the row, the file link and the
 * audit history intact. There is no delete path.
 */
export const materialStates = ['DRAFT', 'PUBLISHED', 'RETIRED'] as const;

export const materialTransitions = {
  DRAFT: ['PUBLISHED'],
  PUBLISHED: ['RETIRED'],
  RETIRED: [],
} as const satisfies Record<string, readonly string[]>;

export type MaterialState = keyof typeof materialTransitions;

export function materialTransitionAllowed(from: string, to: string) {
  const allowed: readonly string[] | undefined =
    materialTransitions[from as MaterialState];
  return allowed !== undefined && allowed.includes(to);
}

/**
 * A material is publishable only when the receipt behind it is clean *right now*.
 *
 * This is the single expression of the publication gate used by the service, and
 * it deliberately mirrors the `material_guard` trigger (which additionally reads
 * the row under a lock). A receipt that is pending, rejected, errored, erased or
 * missing its scan verdict is not publishable, and a receipt that loses its
 * CLEAN state after publication is not downloadable — both directions are
 * re-derived from live state on every request rather than remembered.
 */
export const publishableFileState = 'CLEAN' as const;

export type Publishability =
  | { ok: true }
  | {
      ok: false;
      reason: 'missing' | 'erased' | 'not-clean' | 'unscanned';
    };

export function publishability(file: {
  status: string;
  scannedAt: Date | string | null;
  scanSignature: string | null;
  deletedAt: Date | string | null;
}): Publishability {
  if (file.deletedAt) return { ok: false, reason: 'erased' };
  if (file.status !== publishableFileState)
    return { ok: false, reason: 'not-clean' };
  if (!file.scannedAt || file.scanSignature !== 'OK')
    return { ok: false, reason: 'unscanned' };
  return { ok: true };
}

/**
 * A downloadable material is *published* and *currently clean*.
 *
 * Same reasoning as `publishability`, but for the read direction: retirement and
 * a post-publication demotion to ERROR both remove the bytes without deleting the
 * record of what was published.
 */
export function downloadable(material: {
  status: string;
  file: {
    status: string;
    scannedAt: Date | string | null;
    scanSignature: string | null;
    deletedAt: Date | string | null;
  };
}) {
  return material.status === 'PUBLISHED' && publishability(material.file).ok;
}

/**
 * Title text. It is reduced to a single-line display label, so an author cannot
 * smuggle a line break or a control character into a heading, a `<title>` or an
 * email subject later. Angle brackets and quotes are kept literally: the title is
 * metadata that the UI renders as text children, never as markup.
 */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const printable = z
  .string()
  .trim()
  .refine((value) => !CONTROL_CHARACTERS.test(value), 'Control characters');

export const materialTitleSchema = printable.pipe(z.string().min(1).max(200));

export const materialCreateSchema = z
  .object({
    offeringId: identifier,
    fileId: identifier,
    title: materialTitleSchema,
  })
  .strict();

export const materialUpdateSchema = z
  .object({
    title: materialTitleSchema,
    expectedVersion: z.coerce.number().int().nonnegative(),
  })
  .strict();

export const materialTransitionSchema = z
  .object({ expectedVersion: z.coerce.number().int().nonnegative() })
  .strict();

/**
 * Reader listing. A cursor is opaque to the client; `offeringId` narrows within
 * what the caller may already read and can never widen it. No ordering or
 * filtering field is accepted, so a caller cannot ask for another scope.
 */
export const materialListQuerySchema = z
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
export const materialManageQuerySchema = z
  .object({
    offeringId: identifier.optional(),
    after: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(25).default(25),
  })
  .strict();

/**
 * The author's own upload receipts. Bounded and strictly shaped so a client can
 * only ever ask for a page of its own intake, never another offering's rows.
 */
export const materialUploadQuerySchema = z
  .object({ limit: z.coerce.number().int().min(1).max(50).default(20) })
  .strict();

export const materialIdSchema = identifier;

export type MaterialCursor = { publishedAt: string; id: string };

const CURSOR_VERSION = 'v1';
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * The cursor carries only the position of the last row already authorized for
 * this caller: its ordering instant and identifier. It carries no scope, no
 * filter and no identity, so it cannot be edited into a request for another
 * offering. A tampered or non-canonical cursor is rejected rather than repaired.
 */
export function encodeMaterialCursor(cursor: MaterialCursor) {
  return Buffer.from(
    [CURSOR_VERSION, cursor.publishedAt, cursor.id].join('|'),
    'utf8',
  ).toString('base64url');
}

export function decodeMaterialCursor(value: string) {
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
