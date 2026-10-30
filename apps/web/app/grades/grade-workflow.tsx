'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest } from '../account-request';
import { useHydrated } from '../use-hydrated';

type ScanState = 'PENDING' | 'CLEAN' | 'REJECTED' | 'ERROR';

type StaleReason =
  | null
  | 'REVISION_CHANGED'
  | 'MAXIMUM_CHANGED'
  | 'REVISION_AND_MAXIMUM_CHANGED';

type DraftView = {
  id: string;
  personId: string;
  enrollmentId: string;
  attemptId: string;
  attemptNumber: number | null;
  score: number;
  feedback: string;
  maximumScore: number;
  eligibilityVersion: number;
  version: number;
  confirmedAt: string | null;
  confirmedByMe: boolean;
  authoredByMe: boolean;
  stale: boolean;
  staleReason: StaleReason;
  scoreWithinCurrentMaximum: boolean;
  canConfirm: boolean;
  description: string;
};

type AttemptView = {
  id: string;
  attemptNumber: number;
  receivedAt: string;
  receivedDisplay: string;
  scanState: ScanState;
  available: boolean;
  timely: boolean;
};

type StudentRow = {
  personId: string;
  displayName: string;
  enrollmentId: string | null;
  effectiveDueAt: string;
  effectiveDueDisplay: string;
  deadlineSource: 'ASSIGNMENT' | 'EXTENSION';
  eligibleAttemptId: string | null;
  eligibleAttemptNumber: number | null;
  publicationHeld: boolean;
  lateAttempts: number;
  aLaterAttemptIsNotEligible: boolean;
  publication: {
    ready: boolean;
    blockers: string[];
    description: string;
    canPublish: boolean;
    publishedAt: string | null;
  };
  draft: DraftView | null;
  attempts: AttemptView[];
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
  students: StudentRow[];
};

type OfferingRef = {
  id: string;
  courseCode: string;
  sectionCode: string;
  termCode: string;
  status: string;
};

type Marking = {
  syntheticOnly: boolean;
  draftingRequirement: string;
  manageable: boolean;
  items: AssignmentRow[];
  offerings: OfferingRef[];
  truncated: boolean;
};

/** The stale reason in the words a marker needs, never a raw code alone. */
const staleLabels: Record<Exclude<StaleReason, null>, string> = {
  REVISION_CHANGED:
    'The eligibility revision changed after this draft was saved, so the attempt selection must be rechecked.',
  MAXIMUM_CHANGED:
    'The maximum score changed after this draft was saved, so the score must be rechecked against the new maximum.',
  REVISION_AND_MAXIMUM_CHANGED:
    'Both the eligibility revision and the maximum score changed after this draft was saved, so the selection and the score must be rechecked.',
};

function offeringLabel(row: { courseCode: string; sectionCode: string }) {
  return `${row.courseCode} ${row.sectionCode}`;
}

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

function DraftSummary({ draft }: { draft: DraftView }) {
  return (
    <>
      <p>
        <strong>Draft score:</strong> {draft.score} of {draft.maximumScore}{' '}
        (bound to maximum {draft.maximumScore}) · eligibility version{' '}
        {draft.eligibilityVersion} · draft version {draft.version}
      </p>
      <p>{draft.description}</p>
      {draft.stale && draft.staleReason && (
        <p role="status">
          {staleLabels[draft.staleReason]} A stale draft stays visible but
          cannot be signed off until it is explicitly rechecked.
        </p>
      )}
      {!draft.scoreWithinCurrentMaximum && (
        <p role="alert">
          This score is outside the assignment&apos;s current maximum, so it
          cannot be carried over unchanged.
        </p>
      )}
      <p>
        {draft.authoredByMe
          ? 'You authored this draft.'
          : 'Another marker authored this draft.'}{' '}
        {draft.confirmedAt
          ? draft.confirmedByMe
            ? 'You signed it off. Any later change to the mark, the feedback or the binding withdraws that sign-off.'
            : 'It has a reviewer sign-off. Any later change to the mark, the feedback or the binding withdraws it.'
          : 'It has not been signed off.'}
      </p>
      <FeedbackText text={draft.feedback} />
    </>
  );
}

/**
 * The publication decision for one student's draft.
 *
 * Every word here comes from the server's own readiness decision: the blockers,
 * the plain-language description and the single `canPublish` flag. Nothing is
 * disabled by a client-side guess about the deadline, the scans or the role, and
 * the form carries `method="post"` so a pre-hydration submit can never put the
 * expectations in a URL.
 */
function PublicationPanel({
  assignment,
  student,
  draft,
  hydrated,
  busy,
  onPublish,
}: {
  assignment: AssignmentRow;
  student: StudentRow;
  draft: DraftView;
  hydrated: boolean;
  busy: boolean;
  onPublish: () => void;
}) {
  const publication = student.publication;
  return (
    <section aria-label={`Publication for ${student.displayName}`}>
      <h5>Publication</h5>
      {publication.publishedAt ? (
        <p role="status">
          A result has been released for this student. The published revision is
          immutable and the assignment&apos;s denominator is frozen.
        </p>
      ) : (
        <>
          <p>{publication.description}</p>
          {publication.blockers.length > 0 && (
            <p role="status">
              Release is blocked: {publication.blockers.join(', ')}. A blocked
              release is never forced, and no result is written while any of
              these holds.
            </p>
          )}
          {student.publicationHeld && (
            <p>
              A relevant timely attempt is still waiting for its scan. A pending
              scan is never skipped to release a result early.
            </p>
          )}
          <form
            method="post"
            onSubmit={(event) => {
              event.preventDefault();
              onPublish();
            }}
          >
            <fieldset
              disabled={
                !hydrated ||
                busy ||
                !publication.canPublish ||
                draft.confirmedAt === null ||
                publication.publishedAt !== null
              }
            >
              <button type="submit">
                Publish this result to {student.displayName}
              </button>
            </fieldset>
          </form>
          <p>
            Publishing needs the reviewed instructor action, a signed-off draft
            bound to the current revision, the passed effective deadline with no
            unresolved scan, and an assignment whose denominator is still{' '}
            {assignment.maxScore}.
          </p>
        </>
      )}
    </section>
  );
}

export function GradeWorkflow() {
  const [marking, setMarking] = useState<Marking | null>(null);
  const [loading, setLoading] = useState(true);
  const hydrated = useHydrated();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [draftingFor, setDraftingFor] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState<string | null>(null);
  const submitting = useRef(false);

  async function read<T>(path: string, signal?: AbortSignal) {
    const response = await fetch(path, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
    });
    // A refusal is an ordinary empty state for a reader without marking
    // authority, not an error page that leaks whether the offering exists.
    if (response.status === 403) return null;
    if (!response.ok) throw new Error('Unavailable');
    return (await response.json()) as T;
  }

  async function load(signal?: AbortSignal) {
    const staff = await read<Marking>('/api/grades/assignments', signal);
    if (signal?.aborted) return;
    setMarking(staff);
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal)
      .catch(() => {
        if (!controller.signal.aborted)
          setFeedback({
            kind: 'error',
            message:
              'Grading data unavailable. Sign in with MFA and a live grade grant plus a teaching duty in this offering, then refresh. Nothing is assumed until the backend answers.',
          });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function act(operation: () => Promise<unknown>, message: string) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await operation();
      setDraftingFor(null);
      setEditingDraft(null);
      await load();
      setFeedback({ kind: 'success', message });
    } catch {
      setFeedback({
        kind: 'error',
        message:
          'Change rejected. Your authority, the conflict-of-interest rule, the eligibility revision, the maximum score or the draft version may have changed, or the score or feedback may be outside its allowed range. Refresh before retrying; no success is assumed.',
      });
      await load().catch(() => undefined);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  function submitCreate(
    event: FormEvent<HTMLFormElement>,
    assignment: AssignmentRow,
    student: StudentRow,
  ) {
    event.preventDefault();
    if (!student.eligibleAttemptId) {
      setFeedback({
        kind: 'error',
        message:
          'No timely clean attempt is selected, so there is nothing assessment may bind to yet.',
      });
      return;
    }
    const fields = new FormData(event.currentTarget);
    void act(
      () =>
        accountRequest('/api/grades/drafts', {
          assignmentId: assignment.id,
          enrollmentId: student.enrollmentId!,
          // The exact attempt that is bound is the one the server selected and
          // displayed, sent back explicitly rather than assumed.
          attemptId: student.eligibleAttemptId!,
          score: Number(String(fields.get('score') ?? '').trim()),
          feedback: String(fields.get('feedback') ?? ''),
          expectedEligibilityVersion: assignment.eligibilityVersion,
          expectedMaximumScore: assignment.maxScore,
        }),
      'Draft saved against the current eligibility revision and maximum score, with its audit record in the same transaction.',
    );
  }

  function submitEdit(
    event: FormEvent<HTMLFormElement>,
    assignment: AssignmentRow,
    student: StudentRow,
    draft: DraftView,
  ) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void act(
      () =>
        accountRequest(`/api/grades/drafts/${draft.id}/update`, {
          // Revalidating a stale draft means naming the attempt that is now
          // selected. It is never inferred: it is the identifier the server
          // displayed as the selection for this student.
          attemptId: student.eligibleAttemptId ?? draft.attemptId,
          score: Number(String(fields.get('score') ?? '').trim()),
          feedback: String(fields.get('feedback') ?? ''),
          expectedEligibilityVersion: assignment.eligibilityVersion,
          expectedMaximumScore: assignment.maxScore,
          expectedVersion: draft.version,
        }),
      'Draft updated against the current revision and maximum. A reviewer sign-off, if any, is withdrawn because the content or the binding changed.',
    );
  }

  function submitConfirm(assignment: AssignmentRow, draft: DraftView) {
    void act(
      () =>
        accountRequest(`/api/grades/drafts/${draft.id}/confirm`, {
          expectedEligibilityVersion: assignment.eligibilityVersion,
          expectedMaximumScore: assignment.maxScore,
          expectedVersion: draft.version,
        }),
      'Draft signed off over this exact content and binding. This is not publication: releasing a result is a separate, later step.',
    );
  }

  /**
   * Release the student's confirmed draft.
   *
   * The three expectations are the ones the marker is looking at, sent back
   * explicitly: the eligibility revision, the denominator and the draft version.
   * The route re-reads them under the shared assignment lock and refuses a
   * mismatch rather than reinterpreting it, so a stale screen can never release a
   * value it did not show.
   */
  function submitPublish(assignment: AssignmentRow, draft: DraftView) {
    void act(
      () =>
        accountRequest(`/api/grades/drafts/${draft.id}/publish`, {
          expectedEligibilityVersion: assignment.eligibilityVersion,
          expectedMaximumScore: assignment.maxScore,
          expectedVersion: draft.version,
        }),
      'Result released to that one student. The denominator is now frozen, ordinary grading for this assignment is closed, and the published revision is immutable.',
    );
  }

  return (
    <div aria-busy={busy || loading}>
      <AccountFeedback feedback={feedback} />
      {loading && <p role="status">Loading current grading state…</p>}
      <button
        type="button"
        disabled={busy || loading}
        onClick={() => {
          setMarking(null);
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
        Refresh drafts and eligibility
      </button>
      {!marking && !loading && (
        <p>
          <Link href="/sign-in">Sign in with MFA</Link>
        </p>
      )}

      {marking && !marking.manageable && (
        <p>
          No delivery is gradable from your current authority. Drafting needs
          the exact grade grant, a live teaching duty in the same offering, and
          no enrollment of your own in it. A student never sees a draft here.
        </p>
      )}

      {marking?.manageable && (
        <>
          <h2>Assignments you may mark</h2>
          <p>{marking.draftingRequirement}</p>
          {!marking.items.length && (
            <p>No assignment in a delivery you may mark.</p>
          )}
          <ul aria-label="Gradable assignments">
            {marking.items.map((assignment) => (
              <li key={assignment.id}>
                <article aria-label={`Mark ${assignment.title}`}>
                  <h3>{assignment.title}</h3>
                  <p>
                    {offeringLabel(assignment)} — {assignment.termCode}
                  </p>
                  <p>
                    <strong>Maximum score:</strong> {assignment.maxScore} ·{' '}
                    <strong>Eligibility version:</strong>{' '}
                    {assignment.eligibilityVersion}
                  </p>
                  {assignment.resultsPublished && (
                    <p role="status">
                      A result has already been published for this assignment,
                      so ordinary grading is closed. Existing drafts stay
                      readable as history.
                    </p>
                  )}
                  {!assignment.students.length && (
                    <p>No enrolled student has a gradable attempt yet.</p>
                  )}
                  <ul aria-label={`Students on ${assignment.title}`}>
                    {assignment.students.map((student) => {
                      const draft = student.draft;
                      const drafting = draftingFor === student.personId;
                      const editing = editingDraft === draft?.id;
                      return (
                        <li key={student.personId}>
                          <h4>{student.displayName}</h4>
                          <p>
                            Effective deadline{' '}
                            <time dateTime={student.effectiveDueAt}>
                              {student.effectiveDueDisplay}
                            </time>{' '}
                            (
                            {student.deadlineSource === 'EXTENSION'
                              ? 'individual extension'
                              : 'assignment'}
                            )
                          </p>
                          <p>
                            {student.eligibleAttemptId
                              ? `Selected for assessment: attempt ${student.eligibleAttemptNumber}.`
                              : 'No timely clean attempt is selected, so no draft can bind.'}
                          </p>
                          {student.aLaterAttemptIsNotEligible && (
                            <p>
                              A later attempt exists that is not usable; it
                              never replaces the earlier selected clean attempt.
                            </p>
                          )}
                          {student.lateAttempts > 0 && (
                            <p>
                              {student.lateAttempts} attempt
                              {student.lateAttempts === 1 ? '' : 's'} arrived
                              after the effective deadline and cannot be
                              selected.
                            </p>
                          )}

                          {draft ? (
                            <>
                              <DraftSummary draft={draft} />
                              {editing ? (
                                <form
                                  onSubmit={(event) =>
                                    submitEdit(
                                      event,
                                      assignment,
                                      student,
                                      draft,
                                    )
                                  }
                                  method="post"
                                >
                                  <fieldset disabled={!hydrated || busy}>
                                    <legend>
                                      Edit the draft for {student.displayName}
                                    </legend>
                                    {draft.attemptId !==
                                      student.eligibleAttemptId && (
                                      <p role="status">
                                        Saving this stale draft re-binds it to
                                        the attempt that is selected now
                                        {student.eligibleAttemptNumber
                                          ? ` (attempt ${student.eligibleAttemptNumber})`
                                          : ''}
                                        , not to attempt{' '}
                                        {draft.attemptNumber ?? 'unknown'}. It
                                        is never re-bound silently.
                                      </p>
                                    )}
                                    <label htmlFor={`score-${draft.id}`}>
                                      Score (0 to {assignment.maxScore})
                                    </label>
                                    <input
                                      id={`score-${draft.id}`}
                                      name="score"
                                      type="number"
                                      min={0}
                                      max={assignment.maxScore}
                                      step={1}
                                      required
                                      defaultValue={draft.score}
                                    />
                                    <label htmlFor={`feedback-${draft.id}`}>
                                      Feedback (plain text)
                                    </label>
                                    <textarea
                                      id={`feedback-${draft.id}`}
                                      name="feedback"
                                      rows={5}
                                      maxLength={4000}
                                      defaultValue={draft.feedback}
                                    />
                                    <button type="submit">Save draft</button>
                                    <button
                                      type="button"
                                      onClick={() => setEditingDraft(null)}
                                    >
                                      Cancel
                                    </button>
                                  </fieldset>
                                </form>
                              ) : (
                                <p>
                                  <button
                                    type="button"
                                    disabled={
                                      !hydrated ||
                                      busy ||
                                      assignment.resultsPublished
                                    }
                                    onClick={() => setEditingDraft(draft.id)}
                                  >
                                    Edit draft
                                  </button>
                                </p>
                              )}
                              <p>
                                <button
                                  type="button"
                                  disabled={
                                    !hydrated ||
                                    busy ||
                                    assignment.resultsPublished ||
                                    !draft.canConfirm ||
                                    draft.confirmedAt !== null
                                  }
                                  onClick={() =>
                                    submitConfirm(assignment, draft)
                                  }
                                >
                                  Sign off this draft
                                </button>
                              </p>
                              {!draft.canConfirm && (
                                <p>
                                  Sign-off is unavailable: it needs the reviewed
                                  instructor action and a draft that is bound to
                                  the current revision and maximum. A teaching
                                  assistant may draft but never sign off.
                                </p>
                              )}
                              <PublicationPanel
                                assignment={assignment}
                                student={student}
                                draft={draft}
                                hydrated={hydrated}
                                busy={busy}
                                onPublish={() =>
                                  submitPublish(assignment, draft)
                                }
                              />
                            </>
                          ) : (
                            <>
                              {!drafting && (
                                <p>
                                  <button
                                    type="button"
                                    disabled={
                                      !hydrated ||
                                      busy ||
                                      assignment.resultsPublished ||
                                      !student.eligibleAttemptId
                                    }
                                    onClick={() =>
                                      setDraftingFor(student.personId)
                                    }
                                  >
                                    Start a draft for {student.displayName}
                                  </button>
                                </p>
                              )}
                              {drafting && (
                                <form
                                  onSubmit={(event) =>
                                    submitCreate(event, assignment, student)
                                  }
                                  method="post"
                                >
                                  <fieldset disabled={!hydrated || busy}>
                                    <legend>
                                      Draft a score for {student.displayName}
                                    </legend>
                                    <label
                                      htmlFor={`new-score-${student.personId}`}
                                    >
                                      Score (0 to {assignment.maxScore})
                                    </label>
                                    <input
                                      id={`new-score-${student.personId}`}
                                      name="score"
                                      type="number"
                                      min={0}
                                      max={assignment.maxScore}
                                      step={1}
                                      required
                                    />
                                    <label
                                      htmlFor={`new-feedback-${student.personId}`}
                                    >
                                      Feedback (plain text, shown as written)
                                    </label>
                                    <textarea
                                      id={`new-feedback-${student.personId}`}
                                      name="feedback"
                                      rows={5}
                                      maxLength={4000}
                                    />
                                    <button type="submit">Save draft</button>
                                    <button
                                      type="button"
                                      onClick={() => setDraftingFor(null)}
                                    >
                                      Cancel
                                    </button>
                                  </fieldset>
                                </form>
                              )}
                            </>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </article>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
