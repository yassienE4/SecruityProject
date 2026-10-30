'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest } from '../account-request';

type MembershipRow = {
  id: string;
  userId: string;
  personId: string;
  displayName: string;
  email: string;
  state: string;
  duty: string | null;
  startedAt: string;
  endedAt: string | null;
  version: number;
};
type OfferingRef = {
  id: string;
  courseCode: string;
  sectionCode: string;
  termCode: string;
  status: string;
};
type OwnEnrollment = {
  id: string;
  offeringId: string;
  courseCode: string;
  sectionCode: string;
  termCode: string;
  status: string;
  enrolledAt: string;
  withdrawnAt: string | null;
  version: number;
};
type OwnTeaching = {
  id: string;
  offeringId: string;
  courseCode: string;
  sectionCode: string;
  duty: string;
  assignedAt: string;
  revokedAt: string | null;
  version: number;
};
type View = {
  syntheticOnly: boolean;
  enrollments: OwnEnrollment[];
  teaching: OwnTeaching[];
  manageable: OfferingRef[];
};
type Roster = {
  syntheticOnly: boolean;
  offering: { id: string; status: string; withdrawable: boolean };
  enrollments: MembershipRow[];
  teaching: MembershipRow[];
  truncated: boolean;
};

const duties = ['INSTRUCTOR', 'TEACHING_ASSISTANT', 'COORDINATOR'] as const;

export function EnrollmentWorkflow() {
  const [view, setView] = useState<View | null>(null);
  const [roster, setRoster] = useState<Roster | null>(null);
  const [selected, setSelected] = useState('');
  const [filter, setFilter] = useState<'' | 'ENROLLED' | 'WITHDRAWN'>('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const submitting = useRef(false);

  async function read<T>(path: string, signal?: AbortSignal): Promise<T> {
    const response = await fetch(path, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('Unavailable');
    return (await response.json()) as T;
  }

  async function loadView(signal?: AbortSignal) {
    const next = await read<View>('/api/memberships', signal);
    if (!signal?.aborted) setView(next);
    return next;
  }

  async function loadRoster(
    offeringId: string,
    status = filter,
    signal?: AbortSignal,
  ) {
    if (!offeringId) {
      if (!signal?.aborted) setRoster(null);
      return;
    }
    const query = status ? `?status=${status}` : '';
    const next = await read<Roster>(
      `/api/memberships/offerings/${offeringId}${query}`,
      signal,
    );
    if (!signal?.aborted) setRoster(next);
  }

  useEffect(() => {
    const controller = new AbortController();
    void loadView(controller.signal)
      .then((next) => {
        const first = next.manageable[0]?.id;
        if (!first) return;
        setSelected(first);
        return loadRoster(first, '', controller.signal);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setFeedback({
            kind: 'error',
            message:
              'Membership data unavailable. Sign in with MFA and current delegated membership authority, then refresh.',
          });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  async function act(operation: () => Promise<unknown>, message: string) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await operation();
      await loadView();
      await loadRoster(selected);
      setFeedback({ kind: 'success', message });
    } catch {
      setFeedback({
        kind: 'error',
        message:
          'Change rejected. Authority, offering state or version may have changed, the person may hold no reviewed role for that duty, or the target may not be administrable here. Refresh before retrying; no success is assumed.',
      });
      // A rejected change may have been rejected because the roster is stale.
      await loadRoster(selected).catch(() => setRoster(null));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  function choose(next: string, status = filter) {
    setSelected(next);
    setFeedback(null);
    void loadRoster(next, status).catch(() => setRoster(null));
  }

  function changeFilter(next: '' | 'ENROLLED' | 'WITHDRAWN') {
    setFilter(next);
    void loadRoster(selected, next).catch(() => setRoster(null));
  }

  function submitEnrollment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void act(
      () =>
        accountRequest(`/api/memberships/offerings/${selected}/enrollments`, {
          email: String(fields.get('email')).trim(),
        }),
      'Student enrolled with its membership authority and an audit record in one transaction.',
    );
  }

  function submitTeaching(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void act(
      () =>
        accountRequest(`/api/memberships/offerings/${selected}/teaching`, {
          email: String(fields.get('email')).trim(),
          duty: String(fields.get('duty')),
        }),
      'Teaching duty assigned. The person must already hold the reviewed staff role for it.',
    );
  }

  function withdraw(row: MembershipRow) {
    void act(
      () =>
        accountRequest(
          `/api/memberships/offerings/${selected}/enrollments/${row.id}/withdraw`,
          { expectedVersion: String(row.version) },
        ),
      'Enrollment withdrawn. Access ends on the next request and the history is retained.',
    );
  }

  function revoke(row: MembershipRow) {
    void act(
      () =>
        accountRequest(
          `/api/memberships/offerings/${selected}/teaching/${row.id}/revoke`,
          { expectedVersion: String(row.version) },
        ),
      'Teaching duty revoked. Access ends on the next request and the history is retained.',
    );
  }

  const current = view?.manageable.find((ref) => ref.id === selected);

  return (
    <div aria-busy={busy || loading}>
      <AccountFeedback feedback={feedback} />
      {loading && <p role="status">Loading current membership authority…</p>}
      <button
        type="button"
        disabled={busy || loading}
        onClick={() =>
          void act(
            () => Promise.resolve(),
            'Current membership and offering state refreshed.',
          )
        }
      >
        Refresh current memberships
      </button>
      {!view && !loading && (
        <p>
          <Link href="/sign-in">Sign in with MFA</Link>
        </p>
      )}

      {view && (
        <>
          <h2>My memberships</h2>
          <p>
            Only your own memberships appear here. There is no account directory
            and no way to ask this page whether an address has an account.
          </p>
          <h3>As a student</h3>
          {!view.enrollments.length && <p>No enrollments recorded for you.</p>}
          <ul aria-label="My enrollments">
            {view.enrollments.map((row) => (
              <li key={row.id}>
                {row.courseCode} {row.sectionCode} — {row.termCode} —{' '}
                {row.status}
                {row.withdrawnAt ? ' (withdrawn)' : ''}
              </li>
            ))}
          </ul>
          <h3>As teaching staff</h3>
          {!view.teaching.length && <p>No teaching duties recorded for you.</p>}
          <ul aria-label="My teaching duties">
            {view.teaching.map((row) => (
              <li key={row.id}>
                {row.courseCode} {row.sectionCode} — {row.duty} —{' '}
                {row.revokedAt ? 'revoked' : 'assigned'}
              </li>
            ))}
          </ul>

          <h2>Offerings you may administer</h2>
          {!view.manageable.length && (
            <p>
              No offering is administrable from your current delegated scope.
            </p>
          )}
          {view.manageable.length > 0 && (
            <>
              <label htmlFor="membership-offering">
                Offering to administer
              </label>
              <select
                id="membership-offering"
                value={selected}
                onChange={(event) => choose(event.target.value)}
                disabled={busy}
                aria-describedby="membership-offering-help"
              >
                {view.manageable.map((ref) => (
                  <option key={ref.id} value={ref.id}>
                    {ref.courseCode} {ref.sectionCode} — {ref.termCode} —{' '}
                    {ref.status}
                  </option>
                ))}
              </select>
              <p id="membership-offering-help">
                Every offering is authorized individually. An offering-scoped
                grant never widens to a sibling offering.
              </p>
              <label htmlFor="membership-filter">Show</label>
              <select
                id="membership-filter"
                value={filter}
                onChange={(event) =>
                  changeFilter(
                    event.target.value as '' | 'ENROLLED' | 'WITHDRAWN',
                  )
                }
                disabled={busy}
              >
                <option value="">All enrollment rows</option>
                <option value="ENROLLED">Enrolled only</option>
                <option value="WITHDRAWN">Withdrawn only</option>
              </select>
            </>
          )}

          {current && roster && (
            <>
              <p role="status">
                {current.courseCode} {current.sectionCode} is{' '}
                {roster.offering.status}.
                {roster.offering.withdrawable
                  ? ' Withdrawal is available.'
                  : ' Withdrawal is unavailable in this state.'}
              </p>
              {roster.truncated && (
                <p>
                  This roster reached the bounded page size, so more rows may
                  exist than are shown.
                </p>
              )}

              <h3>Enrolled students</h3>
              {!roster.enrollments.length && (
                <p>No enrollment rows for this offering.</p>
              )}
              <ul aria-label="Enrollment roster">
                {roster.enrollments.map((row) => (
                  <li key={row.id}>
                    <article aria-label={`Enrollment ${row.id}`}>
                      <p>
                        {row.displayName} — {row.state}
                      </p>
                      {row.state === 'ENROLLED' && (
                        <button
                          type="button"
                          disabled={busy || !roster.offering.withdrawable}
                          onClick={() => withdraw(row)}
                        >
                          Withdraw {row.displayName}
                        </button>
                      )}
                    </article>
                  </li>
                ))}
              </ul>

              <form onSubmit={submitEnrollment}>
                <fieldset disabled={busy || !current}>
                  <legend>Enroll a student by exact address</legend>
                  <label htmlFor="membership-enroll-email">
                    Student account email
                  </label>
                  <input
                    id="membership-enroll-email"
                    name="email"
                    type="email"
                    required
                    maxLength={254}
                    autoComplete="off"
                    aria-describedby="membership-enroll-help"
                  />
                  <p id="membership-enroll-help">
                    The exact full address only. There is no search, prefix or
                    wildcard lookup, and an unknown address is refused the same
                    way as an unauthorized one.
                  </p>
                  <button type="submit">Enroll student</button>
                </fieldset>
              </form>

              <h3>Teaching duties</h3>
              {!roster.teaching.length && (
                <p>No teaching assignments for this offering.</p>
              )}
              <ul aria-label="Teaching roster">
                {roster.teaching.map((row) => (
                  <li key={row.id}>
                    <article aria-label={`Teaching assignment ${row.id}`}>
                      <p>
                        {row.displayName} — {row.duty} — {row.state}
                      </p>
                      {row.state === 'ASSIGNED' && (
                        <button
                          type="button"
                          disabled={busy || !roster.offering.withdrawable}
                          onClick={() => revoke(row)}
                        >
                          Revoke {row.displayName}
                        </button>
                      )}
                    </article>
                  </li>
                ))}
              </ul>

              <form onSubmit={submitTeaching}>
                <fieldset disabled={busy || !current}>
                  <legend>Assign a teaching duty by exact address</legend>
                  <label htmlFor="membership-teaching-email">
                    Staff account email
                  </label>
                  <input
                    id="membership-teaching-email"
                    name="email"
                    type="email"
                    required
                    maxLength={254}
                    autoComplete="off"
                    aria-describedby="membership-teaching-help"
                  />
                  <label htmlFor="membership-teaching-duty">Duty</label>
                  <select
                    id="membership-teaching-duty"
                    name="duty"
                    required
                    defaultValue="INSTRUCTOR"
                  >
                    {duties.map((duty) => (
                      <option key={duty} value={duty}>
                        {duty}
                      </option>
                    ))}
                  </select>
                  <p id="membership-teaching-help">
                    A duty never grants the staff role. The person must already
                    hold the reviewed role covering this offering, or the
                    request is refused.
                  </p>
                  <button type="submit">Assign teaching duty</button>
                </fieldset>
              </form>
            </>
          )}
        </>
      )}
    </div>
  );
}
