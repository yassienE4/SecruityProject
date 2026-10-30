'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest } from '../account-request';
import { useHydrated } from '../use-hydrated';

type CoarseCell = { suppressed: boolean; value: number | null };

type Assignment = {
  id: string;
  offeringId: string;
  courseCode: string;
  sectionCode: string;
  termCode: string;
  title: string;
  dueAt: string;
  maxScore: number;
  resultsPublished: boolean;
};

type Catalogue = {
  syntheticOnly: boolean;
  requirement: string;
  threshold: number;
  manageable: boolean;
  canAggregate: boolean;
  canIdentify: boolean;
  canExport: boolean;
  assignments: Assignment[];
  next: string | null;
};

type Aggregate = {
  requirement: string;
  threshold: number;
  assignment: Assignment;
  counts: {
    enrolled: CoarseCell;
    published: CoarseCell;
    pending: CoarseCell;
    amended: CoarseCell;
  };
  meanScore: CoarseCell | { suppressed: boolean; value: number | null };
  notice: string;
};

type Roster = {
  requirement: string;
  assignment: Assignment;
  items: {
    personId: string;
    displayName: string;
    publishedRevision: number | null;
    score: number | null;
    maximumScore: number | null;
    publishedAt: string | null;
    amended: boolean;
    revisionCount: number;
  }[];
  next: string | null;
  truncated: boolean;
  notice: string;
};

type CreatedExport = {
  export: {
    id: string;
    view: string;
    assignmentId: string;
    rowCount: number;
    createdAt: string;
    expiresAt: string;
    downloadPath: string;
  };
};

/**
 * A withheld cell is rendered as an explicit statement, never as `0` and never as
 * the threshold. That is the whole point of the rule: a reader must not be able
 * to mistake "hidden" for "empty" or "exactly five".
 */
function Count({ cell }: { cell: CoarseCell }) {
  if (cell.suppressed || cell.value === null)
    return (
      <span aria-label="Withheld">
        <em>Withheld</em>
      </span>
    );
  return <span>{cell.value}</span>;
}

/**
 * The reporting surface.
 *
 * It offers only what the catalogue said this session actually holds, and every
 * flag it draws came from the same predicate the routes enforce. Nothing here
 * invents a filter, a column picker or a format picker, because the backend has
 * no such surface — drawing one would promise a feature that would be refused.
 */
export function ReportsWorkflow() {
  const [catalogue, setCatalogue] = useState<Catalogue | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [aggregate, setAggregate] = useState<Aggregate | null>(null);
  const [roster, setRoster] = useState<Roster | null>(null);
  const [created, setCreated] = useState<CreatedExport['export'] | null>(null);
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
    const response = await fetch('/api/reports?limit=20', options);
    // No reporting action at all is a refusal, not an empty page: the backend
    // deliberately does not let a missing permission look like "nothing here".
    if (response.status === 403) {
      if (!signal?.aborted) setCatalogue(null);
      return;
    }
    if (!response.ok) throw new Error('Unavailable');
    const next: Catalogue = await response.json();
    if (!signal?.aborted) setCatalogue(next);
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal)
      .catch(() => {
        if (!controller.signal.aborted)
          setFeedback({
            kind: 'error',
            message:
              'Reports unavailable. Sign in with MFA and current reporting authority, then refresh. Nothing is assumed until the backend answers.',
          });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  async function refresh() {
    setFeedback(null);
    setLoading(true);
    try {
      await load();
    } catch {
      setFeedback({
        kind: 'error',
        message: 'Refresh failed. Sign in with MFA and try again.',
      });
    } finally {
      setLoading(false);
    }
  }

  function choose(assignmentId: string) {
    setSelected(assignmentId);
    setAggregate(null);
    setRoster(null);
    setCreated(null);
    setFeedback(null);
  }

  async function readAggregate(assignmentId: string) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      const response = await fetch(`/api/reports/aggregate/${assignmentId}`, {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: AbortSignal.timeout(15000),
      });
      if (response.status === 403) {
        setFeedback({
          kind: 'error',
          message:
            'Counted oversight refused. That view has its own reviewed action, which this session does not hold for this delivery.',
        });
        return;
      }
      if (!response.ok) throw new Error('Unavailable');
      setAggregate((await response.json()) as Aggregate);
    } catch {
      setFeedback({
        kind: 'error',
        message: 'Counted report unavailable. Nothing is assumed.',
      });
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  async function readRoster(assignmentId: string, after?: string) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      const query = new URLSearchParams({ assignmentId, limit: '20' });
      if (after) query.set('after', after);
      const response = await fetch(`/api/reports/assessment?${query}`, {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: AbortSignal.timeout(15000),
      });
      if (response.status === 403) {
        setFeedback({
          kind: 'error',
          message:
            'Named results refused. Individual marks need the separate identifiable-report action, which this session does not hold for this delivery.',
        });
        return;
      }
      if (!response.ok) throw new Error('Unavailable');
      setRoster((await response.json()) as Roster);
    } catch {
      setFeedback({
        kind: 'error',
        message: 'Named report unavailable. Nothing is assumed.',
      });
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  async function requestExport(assignmentId: string) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      const result = (await accountRequest('/api/reports/exports', {
        view: 'ASSESSMENT_ROSTER',
        assignmentId,
      })) as CreatedExport;
      setCreated(result.export);
      setFeedback({
        kind: 'success',
        message: `Export generated: ${result.export.rowCount} rows. It is downloadable until ${new Date(
          result.export.expiresAt,
        ).toLocaleString()}, and each download is authorized again on its own, so losing the authority closes it immediately.`,
      });
    } catch {
      setFeedback({
        kind: 'error',
        message:
          'Export refused. The export action is separate from reading results, and it is re-checked on generation. Nothing was generated.',
      });
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <div aria-busy={busy || loading}>
      <AccountFeedback feedback={feedback} />
      {loading && <p role="status">Loading your report catalogue…</p>}
      <button
        type="button"
        disabled={busy || loading}
        onClick={() => void refresh()}
      >
        Refresh report catalogue
      </button>

      {!catalogue && !loading && (
        <>
          <p>
            No report is readable from your current authority. Counted
            oversight, named results and export are three separate reviewed
            actions; holding none of them is a refusal, not an empty report.
          </p>
          <p>
            <Link href="/sign-in">Sign in with MFA</Link>
          </p>
        </>
      )}

      {catalogue && (
        <>
          <h2>Deliveries you may report on</h2>
          <p>{catalogue.requirement}</p>
          <p role="status">
            Threshold: a group smaller than {catalogue.threshold} is withheld
            entirely. Counted oversight:{' '}
            {catalogue.canAggregate ? 'held' : 'not held'} · named results:{' '}
            {catalogue.canIdentify ? 'held' : 'not held'} · export:{' '}
            {catalogue.canExport ? 'held' : 'not held'}.
          </p>
          {!catalogue.assignments.length && (
            <p>
              No assignment in a delivery you may report on. An empty catalogue
              after a successful read means exactly that; it is not a statement
              that nobody is enrolled anywhere.
            </p>
          )}
          <ul aria-label="Reportable assignments">
            {catalogue.assignments.map((item) => (
              <li key={item.id}>
                <article aria-label={`Report options for ${item.title}`}>
                  <h3>{item.title}</h3>
                  <p>
                    {item.courseCode} {item.sectionCode} — {item.termCode}
                  </p>
                  <p>
                    {item.resultsPublished
                      ? 'Results have been released for this assignment.'
                      : 'No result has been released yet, so the named report is header-only.'}
                  </p>
                  <button
                    type="button"
                    disabled={busy || !hydrated}
                    onClick={() => choose(item.id)}
                  >
                    Select {item.title}
                  </button>
                  {selected === item.id && (
                    <div>
                      {catalogue.canAggregate && (
                        <button
                          type="button"
                          disabled={busy || !hydrated}
                          onClick={() => void readAggregate(item.id)}
                        >
                          Read counted report
                        </button>
                      )}
                      {catalogue.canIdentify && (
                        <button
                          type="button"
                          disabled={busy || !hydrated}
                          onClick={() => void readRoster(item.id)}
                        >
                          Read named report
                        </button>
                      )}
                    </div>
                  )}
                </article>
              </li>
            ))}
          </ul>
          {catalogue.next && (
            <p>
              The catalogue is bounded; more deliveries may exist than are
              listed here. It is a page, not a count of everything.
            </p>
          )}
        </>
      )}

      {aggregate && (
        <section aria-label="Counted report">
          <h2>Counted oversight: {aggregate.assignment.title}</h2>
          <p>{aggregate.notice}</p>
          <dl>
            <dt>Enrolled</dt>
            <dd>
              <Count cell={aggregate.counts.enrolled} />
            </dd>
            <dt>Published</dt>
            <dd>
              <Count cell={aggregate.counts.published} />
            </dd>
            <dt>Pending</dt>
            <dd>
              <Count cell={aggregate.counts.pending} />
            </dd>
            <dt>Amended</dt>
            <dd>
              <Count cell={aggregate.counts.amended} />
            </dd>
            <dt>Mean score</dt>
            <dd>
              <Count cell={aggregate.meanScore} />
            </dd>
          </dl>
          <p>
            A withheld value is not zero: it means the group is smaller than the
            disclosure threshold. This is a disclosure threshold, not
            anonymisation.
          </p>
          <p lang="ar" dir="rtl">
            القيمة المحجوبة ليست صفراً: تعني أن المجموعة أصغر من حد الإفصاح. هذا
            حد إفصاح وليس إخفاء هوية.
          </p>
        </section>
      )}

      {roster && (
        <section aria-label="Named report">
          <h2>Named published results: {roster.assignment.title}</h2>
          <p>{roster.notice}</p>
          {!roster.items.length && (
            <p>
              No live enrollment in this delivery, so there is no named row.
            </p>
          )}
          {roster.items.length > 0 && (
            <table>
              <caption>
                Published revisions within this one assignment. A draft and an
                unreleased mark are structurally absent.
              </caption>
              <thead>
                <tr>
                  <th scope="col">Student</th>
                  <th scope="col">Revision</th>
                  <th scope="col">Score</th>
                  <th scope="col">Revisions</th>
                </tr>
              </thead>
              <tbody>
                {roster.items.map((entry) => (
                  <tr key={entry.personId}>
                    <td>{entry.displayName}</td>
                    <td>
                      {entry.publishedRevision ?? 'Not published'}
                      {entry.amended ? ' (amended)' : ''}
                    </td>
                    <td>
                      {entry.score === null || entry.maximumScore === null
                        ? 'Not published'
                        : `${entry.score} of ${entry.maximumScore}`}
                    </td>
                    <td>{entry.revisionCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {roster.truncated && roster.next && (
            <button
              type="button"
              disabled={busy || !hydrated}
              onClick={() =>
                void readRoster(roster.assignment.id, roster.next!)
              }
            >
              Read the next page
            </button>
          )}
        </section>
      )}

      {catalogue?.canExport && selected && (
        <section aria-label="Export">
          <h2>Export this assignment</h2>
          <p>
            One reviewed view, one assignment, one format. There is no field for
            a column list, a filter or a format, because the backend has no such
            surface; sending one is refused rather than ignored.
          </p>
          <form
            method="post"
            onSubmit={async (event) => {
              // The handler runs *instead of* the native submission. The method is
              // `post` so the pre-hydration fallback can never put anything in the
              // query string, and the controls below stay disabled until the
              // handler is attached.
              event.preventDefault();
              await requestExport(selected);
            }}
          >
            <fieldset disabled={!hydrated || busy}>
              <legend>
                Generate an audited CSV export for the selected assignment
              </legend>
              <button type="submit">Generate export</button>
            </fieldset>
          </form>
          {created && (
            <p role="status">
              Export {created.id} · {created.rowCount} rows ·{' '}
              <a href={created.downloadPath}>Download the CSV</a>. The link is
              not authority: the download route re-checks the export action when
              it is followed.
            </p>
          )}
        </section>
      )}
    </div>
  );
}
