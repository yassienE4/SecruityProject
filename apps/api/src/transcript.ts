import { renderPdf, type PdfLine } from './pdf-document';

export type TranscriptRow = {
  termCode: string;
  courseCode: string;
  courseTitle: string;
  sectionCode: string;
  assignmentTitle: string;
  revision: number;
  score: number;
  maximumScore: number;
  publishedAt: Date;
};

export type Transcript = {
  studentName: string;
  generatedAt: Date;
  rows: TranscriptRow[];
};

/** SRS M04-02: the issue record a signed PDF names. */
export type SignedTranscript = Transcript & {
  issueId: string;
  verifyAt: string;
};

export const transcriptColumns = [
  'term',
  'course',
  'courseTitle',
  'section',
  'assessment',
  'score',
  'maximumScore',
  'revision',
  'publishedAt',
] as const;

/** Same neutralisation as the roster export: no cell can become a formula. */
function cell(value: string | number) {
  const text = String(value);
  const guarded = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${guarded.replace(/"/g, '""')}"`;
}

export function renderTranscriptCsv(transcript: Transcript) {
  const lines = [transcriptColumns.join(',')];
  for (const row of transcript.rows)
    lines.push(
      [
        row.termCode,
        row.courseCode,
        row.courseTitle,
        row.sectionCode,
        row.assignmentTitle,
        row.score,
        row.maximumScore,
        row.revision,
        row.publishedAt.toISOString(),
      ]
        .map(cell)
        .join(','),
    );
  return Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf8');
}

export function renderTranscriptPdf(transcript: SignedTranscript) {
  const lines: PdfLine[] = [
    {
      text: 'Simpsons University - Signed transcript',
      bold: true,
      size: 14,
    },
    { text: 'Synthetic demonstration data. Not an official academic record.' },
    { text: `Student: ${transcript.studentName}` },
    { text: `Generated: ${transcript.generatedAt.toISOString()}` },
    { text: `Verification ID: ${transcript.issueId}` },
    { text: '' },
  ];
  if (!transcript.rows.length)
    lines.push({ text: 'No published results yet.' });
  let term = '';
  for (const row of transcript.rows) {
    if (row.termCode !== term) {
      term = row.termCode;
      lines.push({ text: '' }, { text: `Term ${term}`, bold: true, size: 11 });
    }
    lines.push({
      text: `${row.courseCode} ${row.sectionCode}  ${row.assignmentTitle}:  ${row.score} / ${row.maximumScore}${
        row.revision > 1 ? `  (corrected, revision ${row.revision})` : ''
      }`,
    });
  }
  lines.push(
    { text: '' },
    {
      text: 'Only published results are listed. A result is final once published; corrections appear as later revisions approved by an independent person.',
      size: 8,
    },
    {
      text: `This file is signed with Ed25519. Check it, unchanged, at ${transcript.verifyAt}. Any edit to the file makes the check fail.`,
      size: 8,
    },
  );
  return renderPdf(lines, 'Signed transcript');
}
