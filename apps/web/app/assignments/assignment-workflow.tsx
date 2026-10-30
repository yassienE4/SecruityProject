'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest } from '../account-request';

type ExtensionRow = {
  id: string;
  assignmentId: string;
  enrollmentId: string;
  personId: string;
  displayName?: string;
  newDueAt: string;
  newDueDisplay?: string;
  reason: string;
  version: number;
};

type AssignmentRow = {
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
  maxScore: number;
  eligibilityVersion: number;
  resultsPublished: boolean;
  resultsPublishedAt: string | null;
  version: number;
};

type OwnRow = AssignmentRow & {
  enrollmentId: string | null;
  effectiveDueAt: string;
  effectiveDueDisplay: string;
  deadlineSource: 'ASSIGNMENT' | 'EXTENSION';
};

type ManagedRow = AssignmentRow & { extensions: ExtensionRow[] };
type OfferingRef = {
  id: string;
  courseCode: string;
  sectionCode: string;
  termCode: string;
  status: string;
};
type RosterRow = {
  offeringId: string;
  enrollmentId: string;
  userId: string;
  displayName: string;
};
type Mine = { syntheticOnly: boolean; items: OwnRow[]; truncated: boolean };
type Managed = {
  syntheticOnly: boolean;
  manageable: boolean;
  items: ManagedRow[];
  offerings: OfferingRef[];
  roster: RosterRow[];
  truncated: boolean;
};

/**
 * Converts a wall-clock value (`YYYY-MM-DDTHH:mm` from a `datetime-local` input)
 * in an explicit IANA zone into the UTC instant the API stores. The browser's own
 * zone never participates, so an author in one zone and a reader in another agree
 * on the same instant.
 */
export function zonedToUtcIso(wallClock: string, timeZone: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    wallClock,
  );
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const asUtc = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second ?? 0),
  );
  if (Number.isNaN(asUtc)) return null;
  try {
    // Two passes settle the offset even across a DST boundary: the first guess
    // fixes which offset applies, the second uses that offset's own instant.
    let instant = asUtc;
    for (let pass = 0; pass < 2; pass += 1) {
      const offset = zoneOffsetMs(instant, timeZone);
      if (offset === null) return null;
      instant = asUtc - offset;
    }
    return new Date(instant).toISOString();
  } catch {
    return null;
  }
}

function zoneOffsetMs(instant: number, timeZone: string) {
  try {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const parts = formatter.formatToParts(new Date(instant));
    const read = (type: string) =>
      Number(parts.find((part) => part.type === type)?.value ?? NaN);
    const represented = Date.UTC(
      read('year'),
      read('month') - 1,
      read('day'),
      read('hour'),
      read('minute'),
      read('second'),
    );
    if (Number.isNaN(represented)) return null;
    return represented - instant;
  } catch {
    return null;
  }
}

/** The wall-clock form of a stored instant in an explicit zone, for editing. */
export function utcToZonedWallClock(instant: string, timeZone: string) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(new Date(instant));
    const read = (type: string) =>
      parts.find((part) => part.type === type)?.value ?? '';
    return `${read('year')}-${read('month')}-${read('day')}T${read('hour')}:${read('minute')}`;
  } catch {
    return '';
  }
}

const defaultTimeZone =
  typeof Intl === 'object'
    ? (Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC')
    : 'UTC';

export function AssignmentWorkflow() {
  const [mine, setMine] = useState<Mine | null>(null);
  const [managed, setManaged] = useState<Managed | null>(null);
  const [offering, setOffering] = useState('');
  const [editing, setEditing] = useState<ManagedRow | null>(null);
  const [extensionFor, setExtensionFor] = useState<ManagedRow | null>(null);
  const [editingExtension, setEditingExtension] = useState<ExtensionRow | null>(
    null,
  );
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
    // An actor with no assignment authority is denied the management view and has
    // no assignments of their own; that is an ordinary empty state, not an error.
    if (response.status === 403) return null;
    if (!response.ok) throw new Error('Unavailable');
    return (await response.json()) as T;
  }

  async function load(signal?: AbortSignal) {
    const [own, staff] = await Promise.all([
      read<Mine>('/api/assignments', signal),
      read<Managed>(
        offering
          ? `/api/assignments/managed?offeringId=${encodeURIComponent(offering)}`
          : '/api/assignments/managed',
        signal,
      ),
    ]);
    if (signal?.aborted) return;
    setMine(own);
    setManaged(staff);
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal)
      .catch(() => {
        if (!controller.signal.aborted)
          setFeedback({
            kind: 'error',
            message:
              'Assignment data unavailable. Sign in with MFA and a current assignment grant in this offering, then refresh.',
          });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
    // The initial read is deliberately once; later reads follow an action.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function act(operation: () => Promise<unknown>, message: string) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await operation();
      setEditing(null);
      setExtensionFor(null);
      setEditingExtension(null);
      await load();
      setFeedback({ kind: 'success', message });
    } catch {
      setFeedback({
        kind: 'error',
        message:
          'Change rejected. Your authority, the offering state, the published state or the expected version may have changed, or the value may be outside its allowed range. Refresh before retrying; no success is assumed.',
      });
      await load().catch(() => undefined);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  function instantFrom(fields: FormData, dueField: string, zoneField: string) {
    const wallClock = String(fields.get(dueField) ?? '').trim();
    const timeZone = String(fields.get(zoneField) ?? '').trim();
    if (!wallClock || !timeZone) return null;
    const instant = zonedToUtcIso(wallClock, timeZone);
    return instant ? { dueAt: instant, dueTimeZone: timeZone } : null;
  }

  function submitCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const due = instantFrom(fields, 'dueAt', 'dueTimeZone');
    if (!due) {
      setFeedback({
        kind: 'error',
        message:
          'Enter a deadline and a real IANA time zone such as Europe/Berlin. A fixed offset or an abbreviation is not accepted.',
      });
      return;
    }
    void act(
      () =>
        accountRequest('/api/assignments', {
          offeringId: String(fields.get('offeringId')),
          title: String(fields.get('title')).trim(),
          instructions: String(fields.get('instructions')),
          dueAt: due.dueAt,
          dueTimeZone: due.dueTimeZone,
          maxScore: String(fields.get('maxScore')),
        }),
      'Assignment created with its audit record in the same transaction.',
    );
  }

  function submitEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const row = editing;
    if (!row) return;
    const fields = new FormData(event.currentTarget);
    const due = instantFrom(fields, 'dueAt', 'dueTimeZone');
    if (!due) {
      setFeedback({
        kind: 'error',
        message:
          'Enter a deadline and a real IANA time zone such as Europe/Berlin. A fixed offset or an abbreviation is not accepted.',
      });
      return;
    }
    void act(
      () =>
        accountRequest(`/api/assignments/${row.id}/update`, {
          title: String(fields.get('title')).trim(),
          instructions: String(fields.get('instructions')),
          dueAt: due.dueAt,
          dueTimeZone: due.dueTimeZone,
          maxScore: String(fields.get('maxScore')),
          expectedVersion: String(row.version),
        }),
      'Assignment updated. Eligibility-affecting changes advance the shared version so stale drafts are visibly stale.',
    );
  }

  function submitExtension(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const row = extensionFor;
    if (!row) return;
    const fields = new FormData(event.currentTarget);
    const due = instantFrom(fields, 'newDueAt', 'newDueAtZone');
    if (!due) {
      setFeedback({
        kind: 'error',
        message:
          'Enter a new deadline and a real IANA time zone such as Europe/Berlin.',
      });
      return;
    }
    void act(
      () =>
        accountRequest(`/api/assignments/${row.id}/extensions`, {
          enrollmentId: String(fields.get('enrollmentId')),
          newDueAt: due.dueAt,
          reason: String(fields.get('reason')).trim(),
        }),
      'Extension recorded for that one student. Every other student keeps the assignment deadline.',
    );
  }

  function submitExtensionEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const row = editingExtension;
    if (!row) return;
    const fields = new FormData(event.currentTarget);
    const due = instantFrom(fields, 'newDueAt', 'newDueAtZone');
    if (!due) {
      setFeedback({
        kind: 'error',
        message:
          'Enter a new deadline and a real IANA time zone such as Europe/Berlin.',
      });
      return;
    }
    void act(
      () =>
        accountRequest(
          `/api/assignments/${row.assignmentId}/extensions/${row.id}/update`,
          {
            newDueAt: due.dueAt,
            reason: String(fields.get('reason')).trim(),
            expectedVersion: String(row.version),
          },
        ),
      'Extension updated. A concurrent edit of the same record is refused rather than overwritten.',
    );
  }

  function chooseOffering(next: string) {
    setOffering(next);
    setEditing(null);
    setExtensionFor(null);
    setEditingExtension(null);
    setFeedback(null);
    void read<Managed>(
      next
        ? `/api/assignments/managed?offeringId=${encodeURIComponent(next)}`
        : '/api/assignments/managed',
    )
      .then((result) => setManaged(result))
      .catch(() => setManaged(null));
  }

  const rosterFor = (offeringId: string) =>
    (managed?.roster ?? []).filter((row) => row.offeringId === offeringId);

  return (
    <div aria-busy={busy || loading}>
      <AccountFeedback feedback={feedback} />
      {loading && <p role="status">Loading current assignment authority…</p>}
      <button
        type="button"
        disabled={busy || loading}
        onClick={() =>
          void act(
            () => Promise.resolve(),
            'Current assignment state refreshed.',
          )
        }
      >
        Refresh current assignments
      </button>
      {!mine && !managed && !loading && (
        <p>
          <Link href="/sign-in">Sign in with MFA</Link>
        </p>
      )}

      {mine && (
        <>
          <h2>My assignments</h2>
          <p>
            Only assignments of offerings you are currently enrolled in appear
            here, each with your own effective deadline and the maximum score.
            Another student&apos;s extension never appears and never moves your
            deadline.
          </p>
          {!mine.items.length && <p>No assignments for you.</p>}
          <ul aria-label="My assignments">
            {mine.items.map((row) => (
              <li key={row.id}>
                <article aria-label={`Assignment ${row.title}`}>
                  <h3>{row.title}</h3>
                  <p>
                    {row.courseCode} {row.sectionCode} — {row.termCode}
                  </p>
                  <p>
                    <strong>Due:</strong>{' '}
                    <time dateTime={row.effectiveDueAt}>
                      {row.effectiveDueDisplay}
                    </time>{' '}
                    ({row.dueTimeZone})
                  </p>
                  {row.deadlineSource === 'EXTENSION' ? (
                    <p>
                      This is your individually extended deadline. The original
                      assignment deadline was{' '}
                      <time dateTime={row.dueAt}>{row.dueDisplay}</time>.
                    </p>
                  ) : (
                    <p>
                      This is the assignment deadline, in the time zone named
                      above.
                    </p>
                  )}
                  <p>
                    <strong>Maximum score:</strong> {row.maxScore}
                  </p>
                  <p>{row.instructions}</p>
                  <p>
                    {row.resultsPublished
                      ? 'A result has been published for this assignment.'
                      : 'No result has been published yet.'}
                  </p>
                </article>
              </li>
            ))}
          </ul>
        </>
      )}

      {managed && !managed.manageable && (
        <p>
          No offering is manageable from your current authority. Assignment
          setup, editing and per-student extensions need the exact assignment
          grant and a live teaching duty in the same delivery.
        </p>
      )}

      {managed?.manageable && (
        <>
          <h2>Assignments you may manage</h2>
          <p>
            These are the offerings where you currently hold a live teaching
            duty and the exact assignment grant. An offering-scoped grant never
            widens to a sibling offering.
          </p>
          {managed.offerings.length > 0 && (
            <>
              <label htmlFor="assignment-offering">Filter by offering</label>
              <select
                id="assignment-offering"
                value={offering}
                onChange={(event) => chooseOffering(event.target.value)}
                disabled={busy}
                aria-describedby="assignment-offering-help"
              >
                <option value="">All manageable offerings</option>
                {managed.offerings.map((ref) => (
                  <option key={ref.id} value={ref.id}>
                    {ref.courseCode} {ref.sectionCode} — {ref.termCode} —{' '}
                    {ref.status}
                  </option>
                ))}
              </select>
              <p id="assignment-offering-help">
                Choosing one offering narrows the list and the extension form to
                that exact delivery.
              </p>
            </>
          )}

          {managed.items.length > 0 && (
            <ul aria-label="Managed assignments">
              {managed.items.map((row) => (
                <li key={row.id}>
                  <article aria-label={`Managed assignment ${row.title}`}>
                    <h3>{row.title}</h3>
                    <p>
                      {row.courseCode} {row.sectionCode} — {row.termCode}
                    </p>
                    <p>
                      <strong>Due:</strong>{' '}
                      <time dateTime={row.dueAt}>{row.dueDisplay}</time> (
                      {row.dueTimeZone})
                    </p>
                    <p>
                      <strong>Maximum score:</strong> {row.maxScore}
                    </p>
                    <p>
                      <strong>Eligibility version:</strong>{' '}
                      {row.eligibilityVersion} · <strong>Version:</strong>{' '}
                      {row.version}
                    </p>
                    <p>
                      {row.resultsPublished
                        ? 'A result has been published: the maximum score and the ordinary deadline are frozen. Only the title and instructions may still be corrected.'
                        : 'No result has been published yet. The maximum score and the deadline may still be corrected.'}
                    </p>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setEditing(row);
                        setExtensionFor(null);
                        setEditingExtension(null);
                      }}
                    >
                      Edit {row.title}
                    </button>{' '}
                    <button
                      type="button"
                      disabled={busy || row.resultsPublished}
                      onClick={() => {
                        setExtensionFor(row);
                        setEditing(null);
                        setEditingExtension(null);
                      }}
                    >
                      Extend one student on {row.title}
                    </button>
                    <h4>Individual extensions</h4>
                    {!row.extensions.length && (
                      <p>No student-specific extension on this assignment.</p>
                    )}
                    <ul aria-label={`Extensions for ${row.title}`}>
                      {row.extensions.map((extension) => (
                        <li key={extension.id}>
                          <p>
                            {extension.displayName ?? 'Enrolled student'} —{' '}
                            <time dateTime={extension.newDueAt}>
                              {extension.newDueDisplay}
                            </time>
                          </p>
                          <p>{extension.reason}</p>
                          <button
                            type="button"
                            disabled={busy || row.resultsPublished}
                            onClick={() => {
                              setEditingExtension(extension);
                              setEditing(null);
                              setExtensionFor(null);
                            }}
                          >
                            Edit extension for{' '}
                            {extension.displayName ?? 'student'}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </article>
                </li>
              ))}
            </ul>
          )}

          {editing && (
            <form onSubmit={submitEdit}>
              <fieldset disabled={busy}>
                <legend>Edit {editing.title}</legend>
                <label htmlFor="assignment-edit-title">Title</label>
                <input
                  id="assignment-edit-title"
                  name="title"
                  type="text"
                  required
                  maxLength={200}
                  defaultValue={editing.title}
                />
                <label htmlFor="assignment-edit-instructions">
                  Instructions (plain text)
                </label>
                <textarea
                  id="assignment-edit-instructions"
                  name="instructions"
                  maxLength={8000}
                  defaultValue={editing.instructions}
                />
                <label htmlFor="assignment-edit-due">
                  Deadline, wall clock in the zone below
                </label>
                <input
                  id="assignment-edit-due"
                  name="dueAt"
                  type="datetime-local"
                  required
                  defaultValue={utcToZonedWallClock(
                    editing.dueAt,
                    editing.dueTimeZone,
                  )}
                  disabled={editing.resultsPublished}
                  aria-describedby="assignment-edit-due-help"
                />
                <label htmlFor="assignment-edit-zone">
                  IANA time zone for display
                </label>
                <input
                  id="assignment-edit-zone"
                  name="dueTimeZone"
                  type="text"
                  required
                  maxLength={64}
                  defaultValue={editing.dueTimeZone}
                  aria-describedby="assignment-edit-due-help"
                />
                <p id="assignment-edit-due-help">
                  The instant is stored in UTC; this zone is only how it is
                  shown. A fixed offset such as +02:00 is refused.
                </p>
                <label htmlFor="assignment-edit-score">Maximum score</label>
                <input
                  id="assignment-edit-score"
                  name="maxScore"
                  type="number"
                  required
                  min={1}
                  max={10000}
                  step={1}
                  defaultValue={editing.maxScore}
                  disabled={editing.resultsPublished}
                  aria-describedby="assignment-edit-score-help"
                />
                <p id="assignment-edit-score-help">
                  A whole number between 1 and 10000. It is frozen after the
                  first publication.
                </p>
                <button type="submit">Save assignment</button>{' '}
                <button type="button" onClick={() => setEditing(null)}>
                  Cancel
                </button>
              </fieldset>
            </form>
          )}

          {extensionFor && (
            <form onSubmit={submitExtension}>
              <fieldset disabled={busy}>
                <legend>Record one student&apos;s extension</legend>
                <p>
                  Only a student currently enrolled in {extensionFor.courseCode}{' '}
                  {extensionFor.sectionCode} can be chosen. The new deadline
                  must fall after the assignment deadline and within one year of
                  it.
                </p>
                <label htmlFor="assignment-extension-student">Student</label>
                <select
                  id="assignment-extension-student"
                  name="enrollmentId"
                  required
                  defaultValue=""
                  aria-describedby="assignment-extension-student-help"
                >
                  <option value="" disabled>
                    Choose an enrolled student
                  </option>
                  {rosterFor(extensionFor.offeringId).map((row) => (
                    <option key={row.enrollmentId} value={row.enrollmentId}>
                      {row.displayName}
                    </option>
                  ))}
                </select>
                <p id="assignment-extension-student-help">
                  The list contains only live enrollments of this exact
                  offering.
                </p>
                <label htmlFor="assignment-extension-due">
                  New deadline, wall clock in the zone below
                </label>
                <input
                  id="assignment-extension-due"
                  name="newDueAt"
                  type="datetime-local"
                  required
                />
                <label htmlFor="assignment-extension-zone">
                  IANA time zone for display
                </label>
                <input
                  id="assignment-extension-zone"
                  name="newDueAtZone"
                  type="text"
                  required
                  maxLength={64}
                  defaultValue={extensionFor.dueTimeZone}
                />
                <label htmlFor="assignment-extension-reason">Reason</label>
                <textarea
                  id="assignment-extension-reason"
                  name="reason"
                  required
                  maxLength={500}
                />
                <button type="submit">Record extension</button>{' '}
                <button type="button" onClick={() => setExtensionFor(null)}>
                  Cancel
                </button>
              </fieldset>
            </form>
          )}

          {editingExtension && (
            <form onSubmit={submitExtensionEdit}>
              <fieldset disabled={busy}>
                <legend>
                  Edit extension for{' '}
                  {editingExtension.displayName ?? 'the enrolled student'}
                </legend>
                <label htmlFor="assignment-extension-edit-due">
                  New deadline, wall clock in the zone below
                </label>
                <input
                  id="assignment-extension-edit-due"
                  name="newDueAt"
                  type="datetime-local"
                  required
                  defaultValue={utcToZonedWallClock(
                    editingExtension.newDueAt,
                    'UTC',
                  )}
                />
                <label htmlFor="assignment-extension-edit-zone">
                  IANA time zone for display
                </label>
                <input
                  id="assignment-extension-edit-zone"
                  name="newDueAtZone"
                  type="text"
                  required
                  maxLength={64}
                  defaultValue={defaultTimeZone}
                />
                <label htmlFor="assignment-extension-edit-reason">Reason</label>
                <textarea
                  id="assignment-extension-edit-reason"
                  name="reason"
                  required
                  maxLength={500}
                  defaultValue={editingExtension.reason}
                />
                <button type="submit">Save extension</button>{' '}
                <button type="button" onClick={() => setEditingExtension(null)}>
                  Cancel
                </button>
              </fieldset>
            </form>
          )}

          {managed.offerings.length > 0 && (
            <form onSubmit={submitCreate}>
              <fieldset disabled={busy}>
                <legend>Create an assignment</legend>
                <label htmlFor="assignment-create-offering">Offering</label>
                <select
                  id="assignment-create-offering"
                  name="offeringId"
                  required
                  defaultValue={offering || managed.offerings[0]?.id || ''}
                >
                  {managed.offerings.map((ref) => (
                    <option key={ref.id} value={ref.id}>
                      {ref.courseCode} {ref.sectionCode} — {ref.termCode}
                    </option>
                  ))}
                </select>
                <label htmlFor="assignment-create-title">Title</label>
                <input
                  id="assignment-create-title"
                  name="title"
                  type="text"
                  required
                  maxLength={200}
                />
                <label htmlFor="assignment-create-instructions">
                  Instructions (plain text)
                </label>
                <textarea
                  id="assignment-create-instructions"
                  name="instructions"
                  maxLength={8000}
                />
                <label htmlFor="assignment-create-due">
                  Deadline, wall clock in the zone below
                </label>
                <input
                  id="assignment-create-due"
                  name="dueAt"
                  type="datetime-local"
                  required
                />
                <label htmlFor="assignment-create-zone">
                  IANA time zone for display
                </label>
                <input
                  id="assignment-create-zone"
                  name="dueTimeZone"
                  type="text"
                  required
                  maxLength={64}
                  defaultValue={defaultTimeZone}
                  aria-describedby="assignment-create-help"
                />
                <label htmlFor="assignment-create-score">Maximum score</label>
                <input
                  id="assignment-create-score"
                  name="maxScore"
                  type="number"
                  required
                  min={1}
                  max={10000}
                  step={1}
                  defaultValue={100}
                  aria-describedby="assignment-create-help"
                />
                <p id="assignment-create-help">
                  The deadline is stored as a UTC instant with this zone for
                  display, so it cannot be mistaken for server-local time. The
                  maximum score is a whole number from 1 to 10000.
                </p>
                <button type="submit">Create assignment</button>
              </fieldset>
            </form>
          )}
        </>
      )}
    </div>
  );
}
