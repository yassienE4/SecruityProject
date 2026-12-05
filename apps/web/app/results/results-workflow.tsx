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
              'Results unavailable. You need to be enrolled in a course. Sign in, then refresh.',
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
                message: 'Refresh failed. Sign in, then try again.',
              }),
            )
            .finally(() => setLoading(false));
        }}
      >
        Refresh results
      </button>
      {!results && !loading && (
        <p>
          You have no published results to read.{' '}
          <Link href="/sign-in">Sign in</Link>, then refresh. You need to be
          enrolled in the course.
        </p>
      )}

      {results && !results.manageable && (
        <p>
          None of your courses has a published result yet. You see a result once
          an instructor publishes it.
        </p>
      )}

      {results?.manageable && (
        <>
          <h2>Your enrollments and results</h2>
          <p>{results.requirement}</p>
          {!results.items.length && (
            <p>Your courses have no assignments yet.</p>
          )}
          <ul aria-label="Your results">
            {results.items.map((item) => (
              <li key={item.assignmentId}>
                <article aria-label={`Result for ${item.title}`}>
                  <h3>{item.title}</h3>
                  <p>
                    {item.courseCode} {item.sectionCode} · {item.termCode}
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
                          {item.result.revision}. Every earlier revision is
                          listed below, so you can see what changed.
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
                        ? 'Results for this assignment are published, but not yours. This page shows only your own result.'
                        : 'No result has been released for you yet. You do not see a mark until it is published.'}
                    </p>
                  )}
                </article>
              </li>
            ))}
          </ul>
          {results.truncated && (
            <p>This list has a size limit, so it may not show every course.</p>
          )}
        </>
      )}
    </div>
  );
}
