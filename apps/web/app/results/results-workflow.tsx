'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';

type PublishedView = {
  id: string;
  attemptId: string;
  attemptNumber: number | null;
  revision: number;
  score: number;
  feedback: string;
  maximumScore: number;
  publishedAt: string;
  amended: boolean;
  description: string;
};

type ResultRow = {
  assignmentId: string;
  offeringId: string;
  courseCode: string;
  sectionCode: string;
  termCode: string;
  title: string;
  dueAt: string;
  dueDisplay: string;
  resultsPublished: boolean;
  resultsPublishedAt: string | null;
  result:
    | (PublishedView & {
        correctionReason: string | null;
        history: PublishedView[];
      })
    | null;
};

type Results = {
  syntheticOnly: boolean;
  requirement: string;
  manageable: boolean;
  items: ResultRow[];
  truncated: boolean;
};

/**
 * Feedback is rendered through React as a text child, never as HTML. That is the
 * second half of the plain-text rule whose first half is the API refusing to
 * normalise markup: even `<script>` typed by a marker stays characters on screen.
 */
function FeedbackText({ text }: { text: string }) {
  if (!text) return <p>No written feedback.</p>;
  return (
    <blockquote>
      <p style={{ whiteSpace: 'pre-wrap' }}>{text}</p>
    </blockquote>
  );
}

export function ResultsWorkflow() {
  const [results, setResults] = useState<Results | null>(null);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<Feedback>(null);

  async function load(signal?: AbortSignal) {
    const response = await fetch('/api/grades/results', {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
    });
    // A reader without the self-read action or a live enrollment has no results
    // to see. That is an ordinary empty state, not an error page.
    if (response.status === 403) {
      if (!signal?.aborted) setResults(null);
      return;
    }
    if (!response.ok) throw new Error('Unavailable');
    const body = (await response.json()) as Results;
    if (!signal?.aborted) setResults(body);
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal)
      .catch(() => {
        if (!controller.signal.aborted)
          setFeedback({
            kind: 'error',
            message:
              'Results unavailable. Sign in with MFA and a live enrollment, then refresh. Nothing is assumed until the backend answers.',
          });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div aria-busy={loading}>
      <AccountFeedback feedback={feedback} />
      {loading && <p role="status">Loading your published results…</p>}
      <button
        type="button"
        disabled={loading}
        onClick={() => {
          setResults(null);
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
        Refresh results
      </button>
      {!results && !loading && (
        <p>
          No released result is readable from your current authority.{' '}
          <Link href="/sign-in">Sign in with MFA</Link> with a live enrollment
          in the delivery you are taking.
        </p>
      )}

      {results && !results.manageable && (
        <p>
          You are not enrolled in any delivery with a released result. A result
          becomes visible only to the enrolled student it belongs to, after an
          instructor releases it.
        </p>
      )}

      {results?.manageable && (
        <>
          <h2>Your enrollments and results</h2>
          <p>{results.requirement}</p>
          {!results.items.length && (
            <p>No assignment in a delivery you are enrolled in.</p>
          )}
          <ul aria-label="Your results">
            {results.items.map((item) => (
              <li key={item.assignmentId}>
                <article aria-label={`Result for ${item.title}`}>
                  <h3>{item.title}</h3>
                  <p>
                    {item.courseCode} {item.sectionCode} — {item.termCode}
                  </p>
                  <p>
                    <strong>Deadline:</strong>{' '}
                    <time dateTime={item.dueAt}>{item.dueDisplay}</time>
                  </p>
                  {item.result ? (
                    <>
                      <p role="status">
                        <strong>Published result:</strong> {item.result.score}{' '}
                        of {item.result.maximumScore} · revision{' '}
                        {item.result.revision}
                        {item.result.attemptNumber
                          ? ` · attempt ${item.result.attemptNumber}`
                          : ''}
                      </p>
                      <p>{item.result.description}</p>
                      {item.result.amended && (
                        <p role="status">
                          <strong>Corrected result.</strong> This is revision{' '}
                          {item.result.revision}; every earlier revision stays
                          readable below, so you can see exactly what changed.
                        </p>
                      )}
                      {item.result.correctionReason && (
                        <p>
                          Reason recorded for the correction:{' '}
                          {item.result.correctionReason}
                        </p>
                      )}
                      <FeedbackText text={item.result.feedback} />
                      {item.result.history.length > 1 && (
                        <details>
                          <summary>
                            Earlier published revisions (
                            {item.result.history.length - 1})
                          </summary>
                          <ol>
                            {item.result.history.slice(0, -1).map((entry) => (
                              <li key={entry.id}>
                                Revision {entry.revision}: {entry.score} of{' '}
                                {entry.maximumScore}
                                <FeedbackText text={entry.feedback} />
                              </li>
                            ))}
                          </ol>
                        </details>
                      )}
                    </>
                  ) : (
                    <p role="status">
                      {item.resultsPublished
                        ? 'A result has been published for this assignment, but this is not your own released value: only your own result is ever shown here.'
                        : 'No result has been released for you yet. A draft is never shown, and an unreleased mark is not a result.'}
                    </p>
                  )}
                </article>
              </li>
            ))}
          </ul>
          {results.truncated && (
            <p>
              The list is bounded, so it may not show every delivery. Narrow it
              by asking the backend directly with a specific assignment.
            </p>
          )}
        </>
      )}
    </div>
  );
}
