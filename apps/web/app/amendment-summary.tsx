'use client';

import type { ReactNode } from 'react';

/**
 * One recorded amendment, rendered from the fields the backend sent.
 *
 * Both the marking surface (`/grades`) and the reviewer surface (`/amendments`)
 * show the *same* record: a reviewer must approve the payload a requester
 * actually proposed, so duplicating the markup would let the two views drift
 * until each showed something slightly different. Only the surrounding
 * affordances differ — a requester sees a proposal form, a reviewer sees the
 * decision controls — so the payload itself is rendered once, here.
 *
 * `proposedFeedback`, `reason` and `description` are React text children, never
 * HTML: a marker's `<script>` stays characters on screen.
 */
export type AmendmentDetail = {
  expectedRevision: number;
  resultingRevision: number | null;
  status: string;
  attemptId: string;
  attemptNumber: number | null;
  proposedScore: number;
  proposedFeedback: string;
  reason: string;
  requestedAt: string;
  expiresAt: string;
  description: string;
  requestedByMe: boolean;
};

export function AmendmentSummary({
  amendment,
  heading,
}: {
  amendment: AmendmentDetail;
  /** The heading element this surface's document outline needs. */
  heading: 'h3' | 'h6';
}) {
  const Heading = heading;
  return (
    <>
      <Heading>
        {amendment.status} · revision {amendment.expectedRevision}
        {amendment.resultingRevision ? ` → ${amendment.resultingRevision}` : ''}
      </Heading>
      <p>{amendment.description}</p>
      <ul>
        <li>
          Attempt{' '}
          {amendment.attemptNumber
            ? `${amendment.attemptNumber}`
            : amendment.attemptId}
          , proposed score {amendment.proposedScore}
        </li>
        <li>Reason: {amendment.reason}</li>
        <li>Proposed feedback (plain text): {amendment.proposedFeedback}</li>
        <li>
          Requested{' '}
          <time dateTime={amendment.requestedAt}>{amendment.requestedAt}</time>{' '}
          · expires{' '}
          <time dateTime={amendment.expiresAt}>{amendment.expiresAt}</time>
        </li>
        <li>
          {amendment.requestedByMe
            ? 'You proposed this request, so you cannot decide it.'
            : 'Proposed by somebody else.'}
        </li>
      </ul>
    </>
  );
}

/**
 * The reasons a decision is refused *now*, stated on the surface a marker or a
 * reviewer reads.
 *
 * These sentences are deliberately not part of the error envelope: the API
 * answers a refused decision with a status only, so the reason has to be
 * readable on a page that already knows the caller may act.
 */
export function AmendmentBlockers({
  blockers,
  independenceBlockers,
  children,
}: {
  blockers: string[];
  independenceBlockers: string[];
  children?: ReactNode;
}) {
  return (
    <>
      {blockers.length > 0 && (
        <p role="status">
          This request cannot be decided now: {blockers.join(', ')}.
        </p>
      )}
      {independenceBlockers.length > 0 && (
        <p>
          A correction must be decided by a person who is neither the requester
          nor the student. Another account of the same person is not
          independent.
        </p>
      )}
      {children}
    </>
  );
}
