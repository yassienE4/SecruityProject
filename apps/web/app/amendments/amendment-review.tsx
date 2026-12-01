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
              'Corrections unavailable. Sign in with MFA and current amendment authority, then refresh. Nothing is assumed until the backend answers.',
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
            ? 'Correction approved. The proposed attempt, score and feedback were appended as the next immutable published revision, the frozen denominator is unchanged, and the audit record committed with it.'
            : 'Correction rejected. Nothing was published: the student’s published mark is unchanged and the request stays as the reasoned record of the rejection.',
      });
    } catch {
      setFeedback({
        kind: 'error',
        message:
          'Decision rejected. Your authority, the independence rule, the expiry, the posted version or the revision this request corrects may have changed, or your MFA sign-in may be more than five minutes old: deciding a correction needs a recent sign-in. Sign in again or refresh before retrying; no success is assumed.',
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
      {loading && <p role="status">Loading current correction requests…</p>}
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
                message: 'Refresh failed. Sign in with MFA and try again.',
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
            No correction request is readable from your current authority. A
            request is readable by the person who made it and by a person who
            currently holds the approval action with a live teaching duty in the
            same delivery.
          </p>
          <p>
            <Link href="/sign-in">Sign in with MFA</Link>
          </p>
        </>
      )}

      {listing && (
        <>
          <h2>Correction requests you may read</h2>
          <p>{listing.requirement}</p>
          {listing.pendingReview && (
            <p role="status">
              At least one pending request is yours to decide. Each decision
              applies to exactly the version shown.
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
                          Decide this exact request at version {item.version}
                        </legend>
                        <button
                          type="button"
                          disabled={!item.canApprove}
                          onClick={() => decide(item, 'APPROVE')}
                        >
                          Approve exact request
                        </button>
                        <button
                          type="button"
                          disabled={!item.canReject}
                          onClick={() => decide(item, 'REJECT')}
                        >
                          Reject exact request
                        </button>
                      </fieldset>
                    </AmendmentBlockers>
                  )}
                </article>
              </li>
            ))}
          </ul>
          {listing.truncated && (
            <p>
              More requests exist than are shown here. Narrow the listing rather
              than assuming the rest.
            </p>
          )}
        </>
      )}
    </div>
  );
}
