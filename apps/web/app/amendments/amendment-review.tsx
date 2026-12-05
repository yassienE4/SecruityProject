'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest } from '../account-request';
import { AmendmentBlockers, AmendmentSummary } from '../amendment-summary';
import { useHydrated } from '../use-hydrated';

/**
 * One stored amendment exactly as the decision route reads it.
 *
 * `proposedFeedback` and `reason` are plain text and are rendered as text
 * children: a reviewer reads the payload they are being asked to approve, not a
 * re-rendered version of it.
 */
type Amendment = {
  id: string;
  assignmentId: string;
  personId: string;
  offeringId: string;
  expectedRevision: number;
  resultingRevision: number | null;
  status: string;
  version: number;
  attemptId: string;
  attemptNumber: number | null;
  proposedScore: number;
  proposedFeedback: string;
  reason: string;
  requestedByMe: boolean;
  decidedByMe: boolean;
  requestedAt: string;
  expiresAt: string;
  decidedAt: string | null;
  expired: boolean;
  canApprove: boolean;
  canReject: boolean;
  blockers: string[];
  independenceBlockers: string[];
  description: string;
  canRequestInOffering: boolean;
};

type Listing = {
  syntheticOnly: boolean;
  requirement: string;
  pendingReview: boolean;
  items: Amendment[];
  truncated: boolean;
};

/**
 * The reviewer surface.
 *
 * An approval action is deliberately *not* part of ordinary grading: a reviewer
 * may hold `amendment.approve` without holding `grade.read`, so the marking page
 * cannot be the place a decision is offered. This page reads the one route that
 * projects exactly the requests the caller may see, and offers a decision only
 * where the server already said it is legitimate — the same flags the decision
 * route re-checks inside the committing transaction.
 */
export function AmendmentReviewWorkflow() {
  const [listing, setListing] = useState<Listing | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const hydrated = useHydrated();
  const submitting = useRef(false);

  async function load(signal?: AbortSignal) {
    const options = {
      cache: 'no-store' as const,
      credentials: 'same-origin' as const,
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
    };
    const response = await fetch('/api/amendments?limit=20', options);
    // A refusal is an ordinary empty state for a reader without either audience,
    // not an error page that leaks whether a request exists.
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
              'Corrections unavailable. You need permission to request or decide corrections. Sign in, then refresh.',
          });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  async function decide(item: Amendment, decision: 'APPROVE' | 'REJECT') {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await accountRequest(`/api/amendments/${item.id}/decision`, {
        decision,
        // The version the reviewer saw, sent back explicitly: the route applies
        // the decision to exactly that version or refuses it.
        expectedVersion: item.version,
      });
      await load();
      setFeedback({
        kind: 'success',
        message:
          decision === 'APPROVE'
            ? 'Correction approved. Aegis published the proposed attempt, score and feedback as the next revision. The maximum score is unchanged, and the audit log recorded the decision.'
            : "Correction rejected. Nothing was published. The student's mark is unchanged, and the request stays on record with its reason.",
      });
    } catch {
      setFeedback({
        kind: 'error',
        message:
          'Decision refused. The request changed, expired or was decided, your permission changed, or you are not independent of it. Deciding a correction also needs a sign-in less than 5 minutes old. Refresh the page or sign in again, then try again.',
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
      {loading && <p role="status">Loading correction requests…</p>}
      <button
        type="button"
        disabled={busy || loading}
        onClick={() => {
          setListing(null);
          setFeedback(null);
          void load()
            .catch(() =>
              setFeedback({
                kind: 'error',
                message: 'Refresh failed. Sign in, then try again.',
              }),
            )
            .finally(() => setLoading(false));
        }}
      >
        Refresh correction requests
      </button>
      {!listing && !loading && (
        <>
          <p>
            You have no correction requests to read. You can read a request if
            you made it, or if you can approve corrections and teach the course.
          </p>
          <p>
            <Link href="/sign-in">Sign in</Link>
          </p>
        </>
      )}

      {listing && (
        <>
          <h2>Correction requests</h2>
          <p>{listing.requirement}</p>
          {listing.pendingReview && (
            <p role="status">
              At least one request is waiting for your decision. Each decision
              applies to the exact revision shown.
            </p>
          )}
          {!listing.items.length && <p>No correction request to read.</p>}
          <ul aria-label="Correction requests">
            {listing.items.map((item) => (
              <li key={item.id}>
                <article aria-label={`Correction request ${item.id}`}>
                  <AmendmentSummary amendment={item} heading="h3" />
                  {item.status === 'PENDING' && (
                    <AmendmentBlockers
                      blockers={item.blockers}
                      independenceBlockers={item.independenceBlockers}
                    >
                      <fieldset disabled={!hydrated || busy}>
                        <legend>
                          Decide this request at revision {item.version}
                        </legend>
                        <button
                          type="button"
                          disabled={!item.canApprove}
                          onClick={() => decide(item, 'APPROVE')}
                        >
                          Approve request
                        </button>
                        <button
                          type="button"
                          disabled={!item.canReject}
                          onClick={() => decide(item, 'REJECT')}
                        >
                          Reject request
                        </button>
                      </fieldset>
                    </AmendmentBlockers>
                  )}
                </article>
              </li>
            ))}
          </ul>
          {listing.truncated && (
            <p>There are more requests than this page shows.</p>
          )}
        </>
      )}
    </div>
  );
}
