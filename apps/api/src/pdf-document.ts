/**
 * A minimal, dependency-free PDF 1.4 writer for plain text documents.
 *
 * The transcript (SRS M04-01) needs a printable PDF and nothing else: one
 * standard font, left-aligned lines and page breaks. Writing the few objects by
 * hand avoids pulling a PDF library (and its parser and font attack surface)
 * into the API image. Text is restricted to printable Latin-1 because the
 * standard Helvetica font has no other glyphs; anything else is replaced with
 * `?`, never interpreted. No JavaScript, forms, links or embedded files can
 * appear, because nothing here can write them.
 */

const pageWidth = 595; // A4 in points
const pageHeight = 842;
const margin = 56;
const lineHeight = 15;
const linesPerPage = Math.floor((pageHeight - 2 * margin) / lineHeight);

export type PdfLine = { text: string; bold?: boolean; size?: number };

function printable(text: string) {
  return text
    .replace(/[^\x20-\x7e\xa0-\xff]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

/** Wrap long lines so nothing runs off the page (approximate Helvetica width). */
function wrap(line: PdfLine): PdfLine[] {
  const size = line.size ?? 10;
  const max = Math.floor((pageWidth - 2 * margin) / (size * 0.5));
  if (line.text.length <= max) return [line];
  const words = line.text.split(' ');
  const out: PdfLine[] = [];
  let current = '';
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length > max && current) {
      out.push({ ...line, text: current });
      current = word.slice(0, max);
    } else current = next.slice(0, max);
  }
  if (current) out.push({ ...line, text: current });
  return out;
}

export function renderPdf(lines: readonly PdfLine[], title: string): Buffer {
  const wrapped = lines.flatMap(wrap);
  const pages: PdfLine[][] = [];
  for (let index = 0; index < wrapped.length; index += linesPerPage)
    pages.push(wrapped.slice(index, index + linesPerPage));
  if (!pages.length) pages.push([]);

  // Object numbers: 1 catalog, 2 pages, 3 regular font, 4 bold font, 5 info,
  // then a (page, content) pair per page.
  const objects: string[] = [];
  const pageIds = pages.map((_, index) => 6 + index * 2);
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] =
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objects[4] =
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  objects[5] = `<< /Title (${printable(title)}) /Producer (Aegis LMS) >>`;
  pages.forEach((page, index) => {
    const pageId = pageIds[index]!;
    const contentId = pageId + 1;
    const body = [
      'BT',
      ...page.flatMap((line, row) => [
        `/${line.bold ? 'F2' : 'F1'} ${line.size ?? 10} Tf`,
        `1 0 0 1 ${margin} ${pageHeight - margin - row * lineHeight} Tm`,
        `(${printable(line.text)}) Tj`,
      ]),
      `/F1 8 Tf 1 0 0 1 ${margin} ${margin / 2} Tm (Page ${index + 1} of ${pages.length}) Tj`,
      'ET',
    ].join('\n');
    objects[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`;
    objects[contentId] =
      `<< /Length ${Buffer.byteLength(body, 'latin1')} >>\nstream\n${body}\nendstream`;
  });

  const chunks: Buffer[] = [
    Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1'),
  ];
  let offset = chunks[0]!.length;
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = offset;
    const chunk = Buffer.from(
      `${id} 0 obj\n${objects[id]}\nendobj\n`,
      'latin1',
    );
    chunks.push(chunk);
    offset += chunk.length;
  }
  const xref = [
    'xref',
    `0 ${objects.length}`,
    '0000000000 65535 f ',
    ...offsets
      .slice(1)
      .map((value) => `${String(value).padStart(10, '0')} 00000 n `),
    'trailer',
    `<< /Size ${objects.length} /Root 1 0 R /Info 5 0 R >>`,
    'startxref',
    String(offset),
    '%%EOF',
    '',
  ].join('\n');
  chunks.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(chunks);
}
