import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import type { Request } from 'express';
import { Transform } from 'node:stream';
import Busboy from 'busboy';
import {
  UploadSink,
  readStoredPrivateFile,
  type StoredUpload,
} from './private-file-store';
import {
  inspectPdf,
  maxMultipartRequestBytes,
  maxPdfBytes,
  sanitizeDisplayFilename,
  uploadFieldsSchema,
  type PdfRejection,
} from './private-file-policy';
import { submissionUploadFieldsSchema } from './submission-policy';

/**
 * Bounded `multipart/form-data` receipt.
 *
 * The body is not parsed by the application-wide 16 KiB JSON parser. This
 * parser is installed only on the upload route and enforces, in order:
 *   * the whole request stays within `maxPdfBytes + maxMultipartOverheadBytes`;
 *   * exactly one file part and exactly the two expected text fields;
 *   * the file bytes stream straight into an exclusive
 *     `O_CREAT | O_EXCL | O_NOFOLLOW` sink on the guarded volume, so nothing is
 *     buffered whole in memory or written to a shared upload directory;
 *   * the stored artifact is re-read from disk, hashed and validated as a PDF;
 *     any rejection discards the artifact;
 *   * the receipt is returned only after `finalize()` has fsynced and verified
 *     the durable artifact.
 *
 * Any deviation aborts the sink and throws before a database row exists.
 */

export type ReceivedUpload = {
  fields: { offeringId: string; filename: string };
  stored: StoredUpload;
};

/**
 * A second intake route takes the assignment instead of the offering, because the
 * assignment already fixes the offering. The parser itself is shared: the same
 * bounds, the same single-file rule, the same durable sink and the same PDF
 * inspection apply, so a new route cannot quietly relax them.
 */
export type UploadFieldSet<Fields> = {
  /** Exactly the text parts this route accepts, in no particular order. */
  readonly names: readonly string[];
  /** Strict schema for the accepted parts; an unexpected part is a refusal. */
  parse(raw: Record<string, string>): Fields | null;
  /** The display label to store, after sanitization. */
  displayFilename(fields: Fields): string;
};

export class UploadRefused extends BadRequestException {
  constructor(readonly rejection: PdfRejection | 'missing-file') {
    super();
  }
}

/** The original standalone intake shape: an offering plus a display label. */
export const offeringUploadFields: UploadFieldSet<{
  offeringId: string;
  filename: string;
}> = {
  names: ['offeringId', 'filename'],
  parse(raw) {
    const fields = uploadFieldsSchema.safeParse({
      offeringId: raw.offeringId,
      // The declared display label wins; the transport name is a fallback so an
      // ordinary form post without an explicit label still works.
      filename: raw.filename ?? raw.transportFilename,
    });
    return fields.success ? fields.data : null;
  },
  displayFilename(fields) {
    return fields.filename;
  },
};

/** The assignment submission route: the assignment fixes the offering. */
export const assignmentUploadFields: UploadFieldSet<{
  assignmentId: string;
  filename: string;
}> = {
  names: ['assignmentId', 'filename'],
  parse(raw) {
    const fields = submissionUploadFieldsSchema.safeParse({
      assignmentId: raw.assignmentId,
      filename: raw.filename ?? raw.transportFilename,
    });
    return fields.success ? fields.data : null;
  },
  displayFilename(fields) {
    return fields.filename;
  },
};

/** Refuse a declared length beyond the documented ceiling before reading. */
export function assertContentLength(request: Request) {
  const declared = request.headers['content-length'];
  if (declared === undefined) return;
  const value = Number(declared);
  if (!Number.isFinite(value) || value < 0 || value > maxMultipartRequestBytes)
    // A body over the documented envelope is a size refusal, not a malformed
    // multipart request: the status must say so, and the connection is not read.
    throw new PayloadTooLargeException();
}

export async function receiveUpload<Fields>(
  request: Request,
  root: string,
  fieldSet: UploadFieldSet<Fields>,
): Promise<{ fields: Fields; stored: StoredUpload }> {
  assertContentLength(request);
  const contentType = request.headers['content-type'] ?? '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data;'))
    throw new BadRequestException();

  return new Promise((resolve, reject) => {
    let requestBytes = 0;
    let fileParts = 0;
    let settled = false;
    let tooLarge = false;
    const raw: Record<string, string> = {};
    let sink: UploadSink | undefined;

    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      sink?.discard();
      reject(error);
    };

    let parser: Busboy.Busboy;
    try {
      parser = Busboy({
        headers: request.headers,
        limits: {
          // busboy emits `limit` when the counter *reaches* the value, so the
          // transport bound is one byte above the file bound. That leaves a
          // legitimate 20 MiB file untouched (the sink still refuses a single
          // byte more) while any longer part is truncated and refused.
          fileSize: maxPdfBytes + 1,
          files: 1,
          fields: 2,
          fieldSize: 512,
          fieldNameSize: 64,
          headerPairs: 20,
          // busboy counts the boundary terminator as a part and fires the limit
          // event when the counter equals it, so this is one more than the
          // three parts this form may carry. The effective bounds stay
          // `files: 1` and `fields: 2`.
          parts: 4,
        },
      });
    } catch {
      reject(new BadRequestException());
      return;
    }

    parser.on('file', (name, stream, info) => {
      if (name !== 'file' || fileParts > 0) {
        stream.resume();
        fail(new BadRequestException());
        return;
      }
      fileParts += 1;
      // The transport filename is display metadata only: it never becomes a
      // path, a scanner argument or a URL segment. It is still sanitized so a
      // traversal attempt is refused explicitly rather than quietly dropped.
      if (info.filename !== undefined) raw.transportFilename = info.filename;
      try {
        sink = new UploadSink(root);
      } catch (error) {
        stream.resume();
        fail(error);
        return;
      }
      stream.on('data', (chunk: Buffer) => {
        if (tooLarge) return;
        try {
          sink!.write(chunk);
        } catch {
          tooLarge = true;
          stream.resume();
        }
      });
      // Busboy truncates at the file limit; the truncation flag is what turns
      // that into a refusal instead of a quietly shortened PDF.
      stream.on('limit', () => {
        tooLarge = true;
      });
      stream.on('error', () => fail(new BadRequestException()));
    });

    parser.on('field', (name, value) => {
      if (!fieldSet.names.includes(name)) {
        fail(new BadRequestException());
        return;
      }
      raw[name] = value;
    });

    for (const limited of ['filesLimit', 'fieldsLimit', 'partsLimit'])
      parser.on(limited as never, () => fail(new BadRequestException()));
    parser.on('error', () => fail(new BadRequestException()));

    parser.on('close', () => {
      if (settled) return;
      settled = true;
      // A throw inside an EventEmitter callback does not settle the outer
      // promise — it escapes into the emitter and leaves the request hanging.
      // Every refusal below therefore goes through `reject`, and the partial
      // artifact is always discarded first.
      const refuse = (error: unknown) => {
        sink?.discard();
        reject(error);
      };
      try {
        if (!sink) return refuse(new UploadRefused('missing-file'));
        if (tooLarge) return refuse(new PayloadTooLargeException());
        const fields = fieldSet.parse(raw);
        if (!fields) return refuse(new BadRequestException());
        const display = sanitizeDisplayFilename(
          fieldSet.displayFilename(fields),
        );
        if (!display.ok) return refuse(new BadRequestException());
        // A transport name carrying traversal is refused even though it would
        // never be used as a path, so the caller cannot mistake the request for
        // an accepted one.
        if (raw.transportFilename !== undefined) {
          const transport = sanitizeDisplayFilename(raw.transportFilename);
          if (!transport.ok && transport.reason === 'traversal')
            return refuse(new BadRequestException());
        }
        const stored = sink.finalize();
        // Validate exactly the bytes on disk, not the bytes from the socket.
        const bytes = readStoredPrivateFile(root, stored);
        const inspection = inspectPdf(bytes);
        if (!inspection.ok) return refuse(new UploadRefused(inspection.reason));
        if (stored.byteSize === 0) return refuse(new UploadRefused('empty'));
        resolve({
          fields: { ...fields, filename: display.value } as Fields,
          stored,
        });
      } catch (error) {
        refuse(error);
      }
    });

    // Count the *whole* request, framing included, so the documented multipart
    // overhead budget is a real bound. A Transform sits between the socket and
    // busboy: it observes every byte without stealing the stream from `pipe`,
    // and it stops the request as soon as the envelope is over budget.
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        requestBytes += chunk.byteLength;
        if (requestBytes > maxMultipartRequestBytes) {
          tooLarge = true;
          callback(new PayloadTooLargeException());
          return;
        }
        callback(null, chunk);
      },
    });
    meter.on('error', (error) => fail(error));

    request.pipe(meter).pipe(parser);

    request.on('aborted', () =>
      fail(new BadRequestException('request-aborted')),
    );
  });
}
