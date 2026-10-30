'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { formRequest } from '../account-request';

type ScanState = 'PENDING' | 'CLEAN' | 'REJECTED' | 'ERROR';

type AttemptRow = {
  id: string;
  attemptNumber: number;
  personId: string;
  displayName?: string;
  enrollmentId: string | null;
  privateFileId: string;
  receivedAt: string;
  receivedDisplay: string;
  effectiveDueDisplay: string;
  scanState: ScanState;
  available: boolean;
  scannedAt: string | null;
  failureReason: string | null;
  originalFilename: string;
  timely: boolean;
  description: string;
};

type HeldAttempt = { id: string; attemptNumber: number; scanState: ScanState };

type Assessment = {
  eligibleAttemptId: string | null;
  eligibleAttemptNumber: number | null;
  publicationHeld: boolean;
  heldBy: HeldAttempt[];
  lateAttempts: number;
  aLaterAttemptIsNotEligible: boolean;
};

type AssignmentRow = Assessment & {
  id: string;
  offeringId: string;
  courseCode: string;
  sectionCode: string;
  termCode: string;
  title: string;
  instructions: string;
  dueAt: string;
  dueDisplay: string;
  dueTimeZone: string;
  effectiveDueAt: string;
  effectiveDueDisplay: string;
  deadlineSource: 'ASSIGNMENT' | 'EXTENSION';
  maxScore: number;
  eligibilityVersion: number;
  resultsPublished: boolean;
  resultsPublishedAt: string | null;
};

type OwnRow = AssignmentRow & {
  enrollmentId: string | null;
  attempts: AttemptRow[];
};

type StudentRow = Assessment & {
  personId: string;
  displayName: string;
  enrollmentId: string | null;
  effectiveDueAt: string;
  effectiveDueDisplay: string;
  deadlineSource: 'ASSIGNMENT' | 'EXTENSION';
  attempts: AttemptRow[];
};

type StaffRow = AssignmentRow & {
  students: StudentRow[];
  heldBy: (HeldAttempt & { personId: string })[];
};

type OfferingRef = {
  id: string;
  courseCode: string;
  sectionCode: string;
  termCode: string;
  status: string;
};

type Mine = {
  syntheticOnly: boolean;
  scanRequirement: string;
  items: OwnRow[];
  truncated: boolean;
};

type Marking = {
  syntheticOnly: boolean;
  inspectionRequirement: string;
  manageable: boolean;
  items: StaffRow[];
  offerings: OfferingRef[];
  truncated: boolean;
};

interface SubmissionLimits {
  maxPdfBytes: number;
  accepted: string;
}

/**
 * Scan wording is fixed here rather than derived from the raw enum, so the
 * student reads what the state *means* for assessment: pending is not clean,
 * rejected is never selected, and an error fails closed.
 */
const scanLabels: Record<ScanState, string> = {
  PENDING: 'Pending scan — not usable yet',
  CLEAN: 'Clean — usable when it is the latest timely clean attempt',
  REJECTED: 'Rejected by the scanner — never selected, never downloadable',
  ERROR: 'Scan error — failed closed until a retry reaches a clean verdict',
};

function mebibytes(bytes: number) {
  if (bytes < 1024 * 1024) return `${bytes.toLocaleString('en-GB')} bytes`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function offeringLabel(row: { courseCode: string; sectionCode: string }) {
  return `${row.courseCode} ${row.sectionCode}`;
}

/**
 * One attempt's history row: attempt number, the trusted receipt instant, the
 * derived timeliness and the scan state. The selection is stated per assignment,
 * not per row, because it is the latest timely clean attempt that assessment
 * binds to.
 */
function AttemptHistory({ attempts }: { attempts: AttemptRow[] }) {
  if (!attempts.length) return <p>No attempt received yet.</p>;
  return (
    <ol aria-label="Attempt history">
      {attempts.map((attempt) => (
        <li key={attempt.id}>
          <p>
            <strong>Attempt {attempt.attemptNumber}</strong> ·{' '}
            {scanLabels[attempt.scanState]}
          </p>
          <p>
            Received by the server{' '}
            <time dateTime={attempt.receivedAt}>{attempt.receivedDisplay}</time>{' '}
            (effective deadline {attempt.effectiveDueDisplay}).
          </p>
          <p>{attempt.description}</p>
          {attempt.timely ? (
            <p>{attempt.originalFilename}</p>
          ) : (
            <p>
              {attempt.originalFilename} — late, so it cannot be selected even
              if its scan becomes clean.
            </p>
          )}
          {attempt.available && attempt.scanState === 'CLEAN' && (
            <p>
              <a
                href={`/api/private-files/${attempt.privateFileId}/download`}
                download
              >
                Download attempt {attempt.attemptNumber}
              </a>
            </p>
          )}
          {attempt.failureReason && (
            <p>Failure reason: {attempt.failureReason}</p>
          )}
        </li>
      ))}
    </ol>
  );
}

/** The per-student selection, shared by the student and staff views. */
function Selection({ row }: { row: Assessment }) {
  return (
    <>
      <p>
        {row.eligibleAttemptId
          ? `Selected for assessment: attempt ${row.eligibleAttemptNumber}.`
          : 'No timely clean attempt is selected yet.'}
      </p>
      {row.aLaterAttemptIsNotEligible && (
        <p>
          A later attempt exists that is not usable, so the earlier clean
          attempt is still the selected one. A later pending, rejected or
          errored attempt never erases or downgrades it.
        </p>
      )}
      {row.lateAttempts > 0 && (
        <p>
          {row.lateAttempts} attempt{row.lateAttempts === 1 ? '' : 's'} arrived
          after the effective deadline and cannot be selected. A rejection never
          creates an extension.
        </p>
      )}
      {row.publicationHeld && (
        <p>
          Publication is held: attempt{' '}
          {row.heldBy.map((held) => held.attemptNumber).join(', ')} arrived on
          time but its scan has not resolved. A result is published only after
          the effective deadline and after every relevant timely scan resolves.
        </p>
      )}
    </>
  );
}

export function SubmissionWorkflow() {
  const [mine, setMine] = useState<Mine | null>(null);
  const [marking, setMarking] = useState<Marking | null>(null);
  const [limits, setLimits] = useState<SubmissionLimits | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const submitting = useRef(false);

  async function read<T>(
    path: string,
    signal?: AbortSignal,
  ): Promise<T | null> {
    const response = await fetch(path, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
    });
    // Staff inspection is a narrower rule than the student view: an actor
    // without a live marking grant gets a refusal, which is an ordinary empty
    // state here rather than an error page.
    if (response.status === 403) return null;
    if (!response.ok) throw new Error('Unavailable');
    return (await response.json()) as T;
  }

  async function load(signal?: AbortSignal) {
    const [own, staff, documented] = await Promise.all([
      read<Mine>('/api/submissions', signal),
      read<Marking>('/api/submissions/marking', signal),
      fetch('/api/private-files/limits', {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
          : AbortSignal.timeout(15000),
      }),
    ]);
    if (documented.ok) setLimits((await documented.json()) as SubmissionLimits);
    if (signal?.aborted) return;
    setMine(own);
    setMarking(staff);
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal)
      .catch(() => {
        if (!controller.signal.aborted)
          setFeedback({
            kind: 'error',
            message:
              'Submission history unavailable. Sign in with MFA and a current enrollment or marking grant in this offering, then refresh. Nothing is assumed until the backend answers.',
          });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
    // The initial read is deliberately once; later reads follow an action.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A scan settles asynchronously in the worker, so a pending attempt would
  // otherwise stay visually pending. Poll only while something is unresolved.
  const unresolved = (mine?.items ?? []).some((row) =>
    row.attempts.some(
      (attempt) =>
        attempt.scanState === 'PENDING' || attempt.scanState === 'ERROR',
    ),
  );
  useEffect(() => {
    if (!unresolved) return;
    const controller = new AbortController();
    const timer = setInterval(() => {
      void load(controller.signal).catch(() => undefined);
    }, 2000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unresolved]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const file = fields.get('file');
    if (!(file instanceof File) || file.size === 0) {
      setFeedback({ kind: 'error', message: 'Choose a PDF file to submit.' });
      return;
    }
    // A cheap pre-check only; the backend re-reads the stored bytes and decides.
    if (limits && file.size > limits.maxPdfBytes) {
      setFeedback({
        kind: 'error',
        message: `That file is ${mebibytes(file.size)}. One PDF may be at most ${mebibytes(limits.maxPdfBytes)}.`,
      });
      return;
    }
    const body = new FormData();
    body.set('assignmentId', String(fields.get('assignmentId')));
    // The transport filename is display metadata only: it never becomes a path,
    // a URL or a scanner argument.
    body.set('file', file, file.name);
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    void formRequest('/api/submissions', body)
      .then(async ({ status, result }) => {
        form.reset();
        setMine(null);
        await load();
        if (status === 201) {
          const number =
            typeof result === 'object' &&
            result !== null &&
            'attemptNumber' in result
              ? String(result.attemptNumber)
              : 'the new attempt';
          setFeedback({
            kind: 'success',
            message: `Attempt ${number} received by the server and quarantined. It stays pending until the real ClamAV scan decides, it is not usable for assessment before a clean verdict, and it is not downloadable before then. The receipt time is the server's, not your clock.`,
          });
          return;
        }
        setFeedback({
          kind: 'error',
          message:
            status === 413
              ? 'Refused: the upload exceeds the documented 20 MiB file bound or the multipart envelope.'
              : 'Submission refused. Authority, enrollment, the offering state or the file format may not permit this attempt, and no success is assumed.',
        });
      })
      .catch(() => {
        setMine(null);
        setFeedback({
          kind: 'error',
          message:
            'Submission failed before a receipt was confirmed. Refresh before retrying; no attempt is assumed stored.',
        });
      })
      .finally(() => {
        submitting.current = false;
        setBusy(false);
      });
  }

  return (
    <div aria-busy={busy || loading}>
      <AccountFeedback feedback={feedback} />
      {loading && <p role="status">Loading current submission state…</p>}
      <button
        type="button"
        disabled={busy || loading}
        onClick={() => {
          setMine(null);
          setMarking(null);
          setFeedback(null);
          void load()
            .catch(() =>
              setFeedback({
                kind: 'error',
                message: 'Refresh failed. Sign in with MFA and try again.',
              }),
            )
            .finally(() => setLoading(false));
        }}
      >
        Refresh attempts and scan states
      </button>
      {!mine && !marking && !loading && (
        <p>
          <Link href="/sign-in">Sign in with MFA</Link>
        </p>
      )}

      {mine && (
        <>
          <h2>My assignments and attempts</h2>
          <p>{mine.scanRequirement}</p>
          {!mine.items.length && <p>No assignment is currently open to you.</p>}
          <ul aria-label="My assignments and attempts">
            {mine.items.map((row) => (
              <li key={row.id}>
                <article aria-label={`Assignment ${row.title}`}>
                  <h3>{row.title}</h3>
                  <p>
                    {offeringLabel(row)} — {row.termCode}
                  </p>
                  <p>
                    <strong>Effective deadline:</strong>{' '}
                    <time dateTime={row.effectiveDueAt}>
                      {row.effectiveDueDisplay}
                    </time>{' '}
                    ({row.dueTimeZone})
                  </p>
                  {row.deadlineSource === 'EXTENSION' ? (
                    <p>
                      This is your individually extended deadline. The
                      assignment deadline was{' '}
                      <time dateTime={row.dueAt}>{row.dueDisplay}</time>. A
                      rejected upload never changes it.
                    </p>
                  ) : (
                    <p>
                      This is the assignment deadline, shown in the time zone
                      named above. Only the server&apos;s receipt time of a
                      completed upload decides timeliness.
                    </p>
                  )}
                  <p>
                    <strong>Maximum score:</strong> {row.maxScore}
                  </p>
                  <Selection row={row} />
                  <h4>Attempt history</h4>
                  <AttemptHistory attempts={row.attempts} />
                  <form onSubmit={submit}>
                    <fieldset disabled={busy}>
                      <legend>Submit one PDF for {row.title}</legend>
                      <input type="hidden" name="assignmentId" value={row.id} />
                      <label htmlFor={`submission-file-${row.id}`}>
                        PDF file
                      </label>
                      <input
                        id={`submission-file-${row.id}`}
                        name="file"
                        type="file"
                        required
                        accept="application/pdf,.pdf"
                        aria-describedby={`submission-file-help-${row.id}`}
                      />
                      <p id={`submission-file-help-${row.id}`}>
                        Exactly one PDF
                        {limits
                          ? `, at most ${mebibytes(limits.maxPdfBytes)}`
                          : ', at most 20 MiB'}
                        . A new attempt never deletes an earlier one: the latest
                        timely clean attempt is the one assessment uses.
                      </p>
                      <button type="submit">Upload and queue a scan</button>
                    </fieldset>
                  </form>
                </article>
              </li>
            ))}
          </ul>
        </>
      )}

      {marking && !marking.manageable && (
        <p>
          No offering is inspectable from your current authority. Staff
          inspection needs the exact marking grant and a live teaching duty in
          the same delivery.
        </p>
      )}

      {marking?.manageable && (
        <>
          <h2>Attempts you may inspect</h2>
          <p>{marking.inspectionRequirement}</p>
          {!marking.items.length && (
            <p>No assignment with attempts in a delivery you may inspect.</p>
          )}
          <ul aria-label="Inspected assignments">
            {marking.items.map((row) => (
              <li key={row.id}>
                <article aria-label={`Inspect ${row.title}`}>
                  <h3>{row.title}</h3>
                  <p>
                    {offeringLabel(row)} — {row.termCode}
                  </p>
                  <p>
                    <strong>Deadline:</strong>{' '}
                    <time dateTime={row.dueAt}>{row.dueDisplay}</time> (
                    {row.dueTimeZone}) · <strong>Eligibility version:</strong>{' '}
                    {row.eligibilityVersion}
                  </p>
                  <p>
                    {row.publicationHeld
                      ? 'Publication of a result is held until the listed timely attempts resolve their scan.'
                      : 'No timely attempt is still scanning, so publication is not held by a pending scan.'}
                  </p>
                  {!row.students.length && (
                    <p>No attempt received on this assignment.</p>
                  )}
                  <ul aria-label={`Students on ${row.title}`}>
                    {row.students.map((student) => (
                      <li key={student.personId}>
                        <p>
                          <strong>{student.displayName}</strong> · effective
                          deadline {student.effectiveDueDisplay} (
                          {student.deadlineSource === 'EXTENSION'
                            ? 'individual extension'
                            : 'assignment'}
                          )
                        </p>
                        <Selection row={student} />
                        <AttemptHistory attempts={student.attempts} />
                      </li>
                    ))}
                  </ul>
                </article>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
