import { z } from 'zod';

/**
 * Bounds for one private PDF submission.
 *
 * The file itself is limited to 20 MiB. Multipart framing (boundaries, part
 * headers, the small text field) is accounted for *separately* by
 * `maxMultipartOverhead`, so a legitimate 20 MiB PDF is not rejected because
 * its envelope pushed the request over the file limit, while the whole request
 * still has a hard, documented ceiling. The Next proxy uses the same
 * `maxMultipartRequestBytes` for this route only.
 */
export const maxPdfBytes = 20 * 1024 * 1024; // 20 MiB
export const maxMultipartOverheadBytes = 1024 * 1024; // 1 MiB of framing
export const maxMultipartRequestBytes = maxPdfBytes + maxMultipartOverheadBytes;
export const maxFilenameCharacters = 120;

const pdfHeader = /^%PDF-(\d)\.(\d)$/;
const pdfTrailer = /%%EOF\s*$/;

export type PdfRejection =
  | 'empty'
  | 'missing-header'
  | 'unsupported-version'
  | 'missing-trailer'
  | 'binary-container'
  | 'extension';

/**
 * Structural validation of the bytes we actually stored.
 *
 * This is deliberately not a full PDF parser: the specification forbids
 * executing, converting or extracting uploads, so the control is a bounded
 * marker check plus a positive detection of the common container/other-format
 * disguises. A wrong-format file that happens to begin with `%PDF-` still has
 * to survive ClamAV, and a clean verdict is risk reduction rather than a safety
 * guarantee (recorded in the evidence file).
 */
export function inspectPdf(
  bytes: Uint8Array,
): { ok: true } | { ok: false; reason: PdfRejection } {
  if (bytes.byteLength === 0) return { ok: false, reason: 'empty' };
  // Reject a recognised foreign container first, whatever the declared name,
  // so a `.pdf` that is really a ZIP/PNG/JPEG/gzip is a format mismatch rather
  // than a generic "not a PDF" answer.
  if (isKnownForeignContainer(bytes))
    return { ok: false, reason: 'binary-container' };
  // A PDF header must appear at the start of the file. Adobe allows leading
  // junk before `%PDF-`, but accepting it would let an arbitrary container
  // masquerade as a PDF, so the stricter form is enforced.
  if (bytes.byteLength < 8) return { ok: false, reason: 'missing-header' };
  const head = Buffer.from(bytes.subarray(0, 8)).toString('latin1');
  const match = pdfHeader.exec(head);
  if (!match) return { ok: false, reason: 'missing-header' };
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (
    !(major === 1 && minor >= 0 && minor <= 7) &&
    !(major === 2 && minor === 0)
  )
    return { ok: false, reason: 'unsupported-version' };
  // The trailer search is bounded to the documented tail window rather than a
  // scan of the whole file.
  const tail = Buffer.from(
    bytes.subarray(Math.max(0, bytes.byteLength - 2048)),
  ).toString('latin1');
  if (!pdfTrailer.test(tail)) return { ok: false, reason: 'missing-trailer' };
  return { ok: true };
}

function isKnownForeignContainer(bytes: Uint8Array) {
  const prefix = Buffer.from(bytes.subarray(0, 8));
  return (
    // ZIP/JAR/ODF/DOCX
    prefix.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) ||
    prefix.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x05, 0x06])) ||
    // PNG
    prefix.equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ) ||
    // JPEG
    prefix.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ||
    // GIF
    prefix.subarray(0, 4).toString('latin1') === 'GIF8' ||
    // RAR / 7z / gzip / POSIX tar (ustar at 257)
    prefix.subarray(0, 4).toString('latin1') === 'Rar!' ||
    prefix.subarray(0, 6).toString('latin1') === '7z\u00bc\u00af' ||
    prefix.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b])) ||
    Buffer.from(bytes.subarray(257, 262)).toString('latin1') === 'ustar'
  );
}

/**
 * Whether the *declared* extension is a PDF. The check is on the last segment
 * only; the stored display name is separately sanitized.
 */
export function hasPdfExtension(filename: string) {
  return /\.pdf$/i.test(filename);
}

/**
 * Reduce a client-supplied filename to display metadata.
 *
 * Original names are never used to build a path, a URL, a shell argument or a
 * scanner argument. They are stripped to a bounded, control-free,
 * separator-free label and only ever echoed back inside a quoted
 * `Content-Disposition` value. A name that carries traversal is rejected
 * outright rather than silently repaired, so the uploader learns the input was
 * refused.
 */
export function sanitizeDisplayFilename(
  filename: string,
):
  | { ok: true; value: string }
  | { ok: false; reason: 'traversal' | 'empty' | 'extension' | 'shape' } {
  // Reject any path separators or parent references before normalization: a
  // filename is one path segment by definition.
  if (/[/\\]/.test(filename) || filename.includes('..'))
    return { ok: false, reason: 'traversal' };
  if (/[\u0000-\u001f\u007f]/.test(filename))
    return { ok: false, reason: 'shape' };
  const trimmed = filename.trim();
  if (!trimmed) return { ok: false, reason: 'empty' };
  if (!hasPdfExtension(trimmed)) return { ok: false, reason: 'extension' };
  if (trimmed.startsWith('.')) return { ok: false, reason: 'shape' };
  if ([...trimmed].length > maxFilenameCharacters)
    return { ok: false, reason: 'shape' };
  // Keep a conservative display alphabet. Non-ASCII names are transliterated
  // away rather than trusted; the stored bytes and digest, not the label, are
  // the record of what was uploaded.
  const value = trimmed
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._ ()-]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (!value || !hasPdfExtension(value)) return { ok: false, reason: 'shape' };
  return { ok: true, value };
}

export const uploadFieldsSchema = z
  .object({
    offeringId: z.uuid(),
    filename: z.string().min(1).max(maxFilenameCharacters),
  })
  .strict();

export const privateFileIdSchema = z.uuid();

export const listQuerySchema = z
  .object({
    after: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

export type UploadFields = z.infer<typeof uploadFieldsSchema>;
