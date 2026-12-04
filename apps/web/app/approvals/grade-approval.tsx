'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest } from '../account-request';
import { useHydrated } from '../use-hydrated';

type Approval = {
  draftId: string;
  version: number;
  courseCode: string;
  sectionCode: string;
  termCode: string;
  assignmentTitle: string;
  studentName: string;
  score: number;
  maximumScore: number;
  feedback: string;
  markerName: string;
  confirmerName: string | null;
  confirmedAt: string;
  stale: boolean;
  canApprove: boolean;
  blocker: string | null;
};

type Listing = { requirement: string; items: Approval[] };

/**
 * The SRS M03-03 approver queue. A decision is offered only where the server
 * already said it is legitimate; the route re-checks everything when it commits.
 */
export function GradeApprovalWorkflow() {
  const [listing, setListing] = useState<Listing | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const hydrated = useHydrated();
  const submitting = useRef(false);

  async function load(signal?: AbortSignal) {
    const response = await fetch('/api/grades/approvals', {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
    });
    if (response.status === 403) {
      if (!signal?.aborted) setListing(null);
      return;
    }
    if (!response.ok) throw new Error('Unavailable');
    const next: Listing = await response.json();
    if (!signal?.aborted) setListing(next);
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal)
      .catch(() => {
        if (!controller.signal.aborted)
          setFeedback({
            kind: 'error',
            message:
              'Approvals unavailable. Sign in with MFA and current approval authority, then refresh.',
          });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  async function approve(item: Approval) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await accountRequest(`/api/grades/drafts/${item.draftId}/approve`, {
        expectedVersion: item.version,
      });
      await load();
      setFeedback({
        kind: 'success',
        message:
          'Approved. The instructor may now publish exactly this mark; any change to it withdraws your approval.',
      });
    } catch {
      setFeedback({
        kind: 'error',
        message:
          'Approval refused. The draft may have changed, been published, or you may not be independent of it. Refresh before retrying.',
      });
      await load().catch(() => undefined);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <div aria-busy={busy || loading}>
      <AccountFeedback feedback={feedback} />
      {loading && <p role="status">Loading the approval queue…</p>}
      {!listing && !loading && (
        <>
          <p>
            No approval queue is readable from your current authority. Only an
            academic manager or course coordinator whose delegation covers the
            offering can approve marks.
          </p>
          <p>
            <Link href="/sign-in">Sign in with MFA</Link>
          </p>
        </>
      )}
      {listing && (
        <>
          <h2>Confirmed marks awaiting approval</h2>
          <p>{listing.requirement}</p>
          {!listing.items.length && <p>Nothing is waiting for approval.</p>}
          <ul aria-label="Grade approvals">
            {listing.items.map((item) => (
              <li key={item.draftId}>
                <article aria-label={`Approval for ${item.studentName}`}>
                  <h3>
                    {item.courseCode} {item.sectionCode} ({item.termCode}):{' '}
                    {item.assignmentTitle}
                  </h3>
                  <dl>
                    <dt>Student</dt>
                    <dd>{item.studentName}</dd>
                    <dt>Mark</dt>
                    <dd>
                      {item.score} / {item.maximumScore}
                    </dd>
                    <dt>Feedback</dt>
                    <dd className="plain-text">{item.feedback || '—'}</dd>
                    <dt>Marked by</dt>
                    <dd>{item.markerName}</dd>
                    <dt>Confirmed by</dt>
                    <dd>{item.confirmerName ?? '—'}</dd>
                  </dl>
                  {item.blocker && <p role="note">{item.blocker}</p>}
                  <button
                    type="button"
                    disabled={!hydrated || busy || !item.canApprove}
                    onClick={() => void approve(item)}
                  >
                    Approve this exact mark (version {item.version})
                  </button>
                </article>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
