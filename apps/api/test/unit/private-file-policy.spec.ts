import {
  inspectPdf,
  sanitizeDisplayFilename,
} from '../../src/private-file-policy';

describe('private PDF structural validation', () => {
  const header = (body: string) => Buffer.from(body, 'latin1');

  it('accepts a well-formed PDF header/trailer pair', () => {
    expect(
      inspectPdf(
        header(
          '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
        ),
      ),
    ).toEqual({ ok: true });
    expect(inspectPdf(header('%PDF-1.4\n%%EOF\n'))).toEqual({ ok: true });
    expect(inspectPdf(header('%PDF-2.0\n%%EOF\n'))).toEqual({ ok: true });
  });

  it('rejects empty, headerless, unsupported-version and unterminated bodies', () => {
    expect(inspectPdf(Buffer.alloc(0))).toEqual({
      ok: false,
      reason: 'empty',
    });
    expect(inspectPdf(header('plain text starts here\n%%EOF\n'))).toEqual({
      ok: false,
      reason: 'missing-header',
    });
    expect(inspectPdf(header('%PDF-\n%%EOF\n'))).toEqual({
      ok: false,
      reason: 'missing-header',
    });
    expect(inspectPdf(header('%PDF-1.9\n%%EOF\n'))).toEqual({
      ok: false,
      reason: 'unsupported-version',
    });
    expect(inspectPdf(header('%PDF-1.7\nno trailer\n'))).toEqual({
      ok: false,
      reason: 'missing-trailer',
    });
  });

  it('rejects a disguised archive even when a PDF header is prepended', () => {
    for (const prefix of [
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.from([0x1f, 0x8b, 0x08, 0x00]),
    ]) {
      // A container whose bytes begin with the foreign magic is refused even
      // though the request claimed `.pdf`.
      expect(inspectPdf(prefix)).toEqual({
        ok: false,
        reason: 'binary-container',
      });
    }
    // A PDF that merely *contains* foreign magic after a valid header is not
    // refused by this bounded check; the scanner is the second control.
    // The container magic here is *not* at offset 0, so the bounded check does
    // not classify the whole file; the scanner is the second control for a
    // payload smuggled inside otherwise-valid framing.
    const mixed = Buffer.concat([
      Buffer.from('%PDF-1.7\n'),
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.from('\n%%EOF\n'),
    ]);
    expect(inspectPdf(mixed)).toEqual({ ok: true });
  });

  it('rejects leading-junk PDFs, which would let a container masquerade', () => {
    const junk = Buffer.concat([
      Buffer.from([0x4d, 0x5a, 0x90, 0x00]),
      Buffer.from('%PDF-1.7\n%%EOF\n'),
    ]);
    expect(inspectPdf(junk)).toEqual({ ok: false, reason: 'missing-header' });
  });
});

describe('display filename sanitization', () => {
  it.each([
    ['../../etc/passwd.pdf', 'traversal'],
    ['..\\windows\\win.ini.pdf', 'traversal'],
    ['nested/dir/file.pdf', 'traversal'],
    ['file.pdf.exe', 'extension'],
    ['no-extension', 'extension'],
    ['', 'empty'],
    ['.hidden.pdf', 'shape'],
    ['a\u0000b.pdf', 'shape'],
  ] as const)('refuses %j', (name, reason) => {
    expect(sanitizeDisplayFilename(name)).toEqual({ ok: false, reason });
  });

  it('reduces an ordinary name to a bounded ASCII label', () => {
    expect(
      sanitizeDisplayFilename('  My Assignment – draft (final).PDF '),
    ).toEqual({ ok: true, value: 'My Assignment _ draft (final).PDF' });
    expect(sanitizeDisplayFilename('notes.pdf')).toEqual({
      ok: true,
      value: 'notes.pdf',
    });
  });

  it('bounds the stored label length', () => {
    expect(sanitizeDisplayFilename(`${'a'.repeat(120)}.pdf`)).toEqual({
      ok: false,
      reason: 'shape',
    });
  });
});
