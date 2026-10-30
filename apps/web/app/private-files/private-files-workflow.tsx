'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { formRequest } from '../account-request';

type PrivateFile = {
  id: string;
  offeringId: string;
  originalFilename: string;
  byteSize: number;
  status: 'PENDING' | 'CLEAN' | 'REJECTED' | 'ERROR';
  receivedAt: string;
  scannedAt: string | null;
  failureReason: string | null;
  downloadable: boolean;
};
type Offering = {
  id: string;
  courseCode: string | null;
  sectionCode: string | null;
};
type Intake = {
  syntheticOnly: boolean;
  scanRequirement: string;
  items: PrivateFile[];
  offerings: Offering[];
};

/**
 * Status wording is fixed here rather than derived from the raw enum, so the
 * uploader reads what the state *means* for assessment use: pending is not
 * clean, rejected is not a resubmission, and error is not a pass.
 */
const statusLabels: Record<PrivateFile['status'], string> = {
  PENDING: 'Pending scan — not downloadable',
  CLEAN: 'Clean — downloadable',
  REJECTED: 'Rejected by the scanner — never downloadable',
  ERROR: 'Scan error — failed closed, not downloadable',
};

function mebibytes(bytes: number) {
  // A small synthetic PDF would otherwise read as "0.00 MiB", which looks like
  // an empty upload; show the exact byte count below one mebibyte.
  if (bytes < 1024 * 1024) return `${bytes.toLocaleString('en-GB')} bytes`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function offeringLabel(offering: Offering) {
  if (offering.courseCode && offering.sectionCode)
    return `${offering.courseCode} ${offering.sectionCode}`;
  return `Offering ${offering.id}`;
}

export function PrivateFilesWorkflow() {
  const [intake, setIntake] = useState<Intake | null>(null);
  const [limits, setLimits] = useState<{
    maxPdfBytes: number;
    accepted: string;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const submitting = useRef(false);

  async function load(signal?: AbortSignal) {
    const options = {
      cache: 'no-store' as const,
      credentials: 'same-origin' as const,
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
    };
    const [listing, documented] = await Promise.all([
      fetch('/api/private-files', options),
      fetch('/api/private-files/limits', options),
    ]);
    if (!listing.ok) throw new Error('Unavailable');
    const next: Intake = await listing.json();
    if (documented.ok) setLimits(await documented.json());
    if (!signal?.aborted) setIntake(next);
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal)
      .catch(() => {
        if (!controller.signal.aborted)
          setFeedback({
            kind: 'error',
            message:
              'Private files unavailable. Sign in with MFA, then refresh. Nothing is shown or assumed until the backend answers.',
          });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  // A scan settles asynchronously in the worker, so a pending receipt would
  // otherwise stay visually pending until a manual refresh. Poll the status read
  // only while something is actually pending, and stop on the first terminal
  // state; this is a status display, never an authorization shortcut.
  const pendingCount = (intake?.items ?? []).filter(
    (item) => item.status === 'PENDING',
  ).length;
  useEffect(() => {
    if (pendingCount === 0) return;
    const controller = new AbortController();
    const timer = setInterval(() => {
      void load(controller.signal).catch(() => undefined);
    }, 2000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [pendingCount]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const file = fields.get('file');
    if (!(file instanceof File) || file.size === 0) {
      setFeedback({ kind: 'error', message: 'Choose a PDF file to upload.' });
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
    body.set('offeringId', String(fields.get('offeringId')));
    // The transport filename is display metadata only: it never becomes a path,
    // a URL or a scanner argument.
    body.set('file', file, file.name);
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    void formRequest('/api/private-files', body)
      .then(async ({ status, result }) => {
        form.reset();
        setIntake(null);
        await load();
        if (status === 201) {
          const id =
            typeof result === 'object' && result !== null && 'id' in result
              ? String(result.id)
              : 'the new receipt';
          setFeedback({
            kind: 'success',
            message: `Receipt ${id} accepted and quarantined. It stays pending until the scanner decides, and it is not downloadable before then.`,
          });
          return;
        }
        setFeedback({
          kind: 'error',
          message:
            status === 413
              ? 'Refused: the upload exceeds the documented 20 MiB file bound or the multipart envelope.'
              : 'Upload refused. Authority, enrolment or format may not permit this file, and no success is assumed.',
        });
      })
      .catch(() => {
        setIntake(null);
        setFeedback({
          kind: 'error',
          message:
            'Upload failed before a receipt was confirmed. Refresh before retrying; the file is not assumed stored.',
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
      {loading && <p role="status">Loading current private-file state…</p>}
      <button
        type="button"
        disabled={busy || loading}
        onClick={() => {
          setIntake(null);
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
        Refresh scan states
      </button>
      {!intake && !loading && (
        <p>
          <Link href="/sign-in">Sign in with MFA</Link>
        </p>
      )}
      {intake && (
        <>
          <h2>Submit one private PDF</h2>
          <p>
            {intake.scanRequirement} Accepted type:{' '}
            {limits?.accepted ?? 'application/pdf'}
            {limits ? `, at most ${mebibytes(limits.maxPdfBytes)}` : ''}.
          </p>
          {!intake.offerings.length ? (
            <p>
              No offering currently allows your upload. A current enrolment and
              the upload grant are both required; contact the offering team
              rather than uploading elsewhere.
            </p>
          ) : (
            <form onSubmit={submit}>
              <fieldset disabled={busy}>
                <legend>Upload for an offering you are enrolled in</legend>
                <label htmlFor="private-file-offering">Offering</label>
                <select
                  id="private-file-offering"
                  name="offeringId"
                  required
                  defaultValue={intake.offerings[0]?.id}
                >
                  {intake.offerings.map((offering) => (
                    <option key={offering.id} value={offering.id}>
                      {offeringLabel(offering)}
                    </option>
                  ))}
                </select>
                <label htmlFor="private-file-file">PDF file</label>
                <input
                  id="private-file-file"
                  name="file"
                  type="file"
                  required
                  accept="application/pdf,.pdf"
                  aria-describedby="private-file-file-help"
                />
                <p id="private-file-file-help">
                  Exactly one PDF, at most 20&nbsp;MiB. The declared name is
                  display metadata; the stored name is random and exclusive.
                  Path separators and non-PDF names are refused rather than
                  repaired.
                </p>
                <button type="submit">Upload and queue a scan</button>
              </fieldset>
            </form>
          )}

          <h2>Your receipts</h2>
          {!intake.items.length && <p>No visible receipts yet.</p>}
          <ul aria-label="Private file receipts">
            {intake.items.map((file) => (
              <li key={file.id}>
                <article aria-label={`Private file ${file.originalFilename}`}>
                  <h3>{file.originalFilename}</h3>
                  <p>
                    {statusLabels[file.status]} · {mebibytes(file.byteSize)} ·{' '}
                    received{' '}
                    <time dateTime={file.receivedAt}>{file.receivedAt}</time>
                    {file.scannedAt && (
                      <>
                        {' '}
                        · scanned{' '}
                        <time dateTime={file.scannedAt}>{file.scannedAt}</time>
                      </>
                    )}
                  </p>
                  {file.downloadable ? (
                    <a href={`/api/private-files/${file.id}/download`} download>
                      Download {file.originalFilename}
                    </a>
                  ) : (
                    <p>
                      No download is offered for this state. Bytes are served
                      only for a clean receipt you may currently read.
                    </p>
                  )}
                  {file.failureReason && (
                    <p>Failure reason: {file.failureReason}</p>
                  )}
                </article>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
