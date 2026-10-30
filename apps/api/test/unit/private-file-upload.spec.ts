import type { Request } from 'express';
import { PayloadTooLargeException } from '@nestjs/common';
import {
  maxMultipartRequestBytes,
  maxPdfBytes,
} from '../../src/private-file-policy';
import { assertContentLength } from '../../src/private-file-upload';

/**
 * The declared-length guard runs before a single byte of the body is read, so
 * it is tested directly rather than through a socket: a raw `content-length`
 * larger than the actual body makes the HTTP client and the server disagree
 * about the frame, which tests the transport, not the guard.
 */
function withLength(contentLength: string | undefined) {
  return {
    headers:
      contentLength === undefined ? {} : { 'content-length': contentLength },
  } as unknown as Request;
}

describe('upload content-length guard', () => {
  it('accepts a declared length at or under the documented whole-request ceiling', () => {
    expect(() => assertContentLength(withLength(undefined))).not.toThrow();
    expect(() =>
      assertContentLength(withLength(String(maxMultipartRequestBytes))),
    ).not.toThrow();
    expect(() =>
      assertContentLength(withLength(String(maxPdfBytes + 4096))),
    ).not.toThrow();
  });

  it('refuses an over-ceiling or nonsensical declared length with 413', () => {
    for (const declared of [
      String(maxMultipartRequestBytes + 1),
      '-1',
      'NaN',
      'Infinity',
    ]) {
      expect(() => assertContentLength(withLength(declared))).toThrow(
        PayloadTooLargeException,
      );
    }
  });

  it('keeps the file bound and the envelope bound distinct and documented', () => {
    expect(maxPdfBytes).toBe(20 * 1024 * 1024);
    expect(maxMultipartRequestBytes).toBe(maxPdfBytes + 1024 * 1024);
  });
});
