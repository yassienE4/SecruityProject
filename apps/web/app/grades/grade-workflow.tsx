'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest } from '../account-request';
import { AmendmentBlockers, AmendmentSummary } from '../amendment-summary';
import { useHydrated } from '../use-hydrated';

type ScanState = 'PENDING' | 'CLEAN' | 'REJECTED' | 'ERROR';

type StaleReason =
  | null
  | 'REVISION_CHANGED'
  | 'MAXIMUM_CHANGED'
  | 'REVISION_AND_MAXIMUM_CHANGED';

type DraftView = {
  id: string;
  gradeId: string;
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
  results: PublishedView[];
  amendments: AmendmentBlock;
  attempts: AttemptView[];
};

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

type AmendmentView = {
  id: string;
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
};

type AmendmentBlock = {
  gradeId: string | null;
  latestRevision: number | null;
  canRequest: boolean;
  canApprove: boolean;
  canReject: boolean;
  items: AmendmentView[];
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
    'The selected attempt changed after this draft was saved. Recheck which attempt the draft marks.',
  MAXIMUM_CHANGED:
    'The maximum score changed after this draft was saved. Recheck the score against the new maximum.',
  REVISION_AND_MAXIMUM_CHANGED:
    'The selected attempt and the maximum score both changed after this draft was saved. Recheck both.',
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
        <strong>Draft score:</strong> {draft.score} of {draft.maximumScore} ·
        draft revision {draft.version}
      </p>
      <p>{draft.description}</p>
      {draft.stale && draft.staleReason && (
        <p role="status">
          {staleLabels[draft.staleReason]} Nobody can sign off this stale draft
          until you save it again.
        </p>
      )}
      {!draft.scoreWithinCurrentMaximum && (
        <p role="alert">
          This score is above the assignment's current maximum. Enter a new
          score.
        </p>
      )}
      <p>
        {draft.authoredByMe
          ? 'You authored this draft.'
          : 'Another marker authored this draft.'}{' '}
        {draft.confirmedAt
          ? draft.confirmedByMe
            ? 'You signed it off. Changing the mark, the feedback or the attempt withdraws your sign-off.'
            : 'An instructor signed it off. Changing the mark, the feedback or the attempt withdraws the sign-off.'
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
          This student's result is published. Nobody can edit the published
          revision, and the assignment's maximum score is now fixed.
        </p>
      ) : (
        <>
          <p>{publication.description}</p>
          {publication.blockers.length > 0 && (
            <p role="status">
              Release is blocked: {publication.blockers.join(', ')}. Aegis
              publishes nothing until every one of these is resolved.
            </p>
          )}
          {student.publicationHeld && (
            <p>
              An on-time attempt is still waiting for its virus scan. Aegis
              waits for the scan before publishing.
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
            To publish, you need an instructor role and a draft that is signed
            off and up to date. The student's deadline must have passed, every
            virus scan must be finished, and the maximum score must still be{' '}
            {assignment.maxScore}.
          </p>
        </>
      )}
    </section>
  );
}

/**
 * The correction workflow for one student's published result.
 *
 * A published revision is immutable, so the only way a mark changes is this
 * panel: a reasoned proposal that names one exact published revision, one exact
 * attempt, one exact score, one exact plain-text feedback body and a reason,
 * followed by a decision from a *different* person. Nothing here decides whether
 * a proposal or a decision is allowed — the server does, under the shared
 * assignment lock, and every flag and blocker below is its answer.
 *
 * Two shapes are deliberate:
 *
 *   * The proposal form carries `method="post"` and is disabled until hydration,
 *     so a pre-hydration click can never turn a correction into a `GET` with its
 *     fields in the query string.
 *   * There is no edit form. A changed payload is a new request, never an edit of
 *     an approved one, so the only controls on a recorded request are the
 *     decision controls.
 */
function AmendmentPanel({
  student,
  hydrated,
  busy,
  onRequest,
  onDecide,
}: {
  student: StudentRow;
  hydrated: boolean;
  busy: boolean;
  onRequest: (event: FormEvent<HTMLFormElement>) => void;
  onDecide: (
    id: string,
    decision: 'APPROVE' | 'REJECT',
    version: number,
  ) => void;
}) {
  const block = student.amendments;
  const latest = student.results[student.results.length - 1];
  if (!latest) return null;
  const open = block.items.find(
    (item) =>
      item.status !== 'REJECTED' && item.expectedRevision === latest.revision,
  );
  return (
    <section aria-label={`Grade amendments for ${student.displayName}`}>
      <h5>Amendments</h5>
      <p>
        Published revision {latest.revision} stands at {latest.score} of{' '}
        {latest.maximumScore} and nobody can edit it. A correction is a new
        request that names this revision, the attempt, the score, the feedback
        and a reason. Only a different eligible person can approve it. Approving
        adds revision {latest.revision + 1}. The maximum score stays the same.
      </p>
      {block.items.length > 0 && (
        <ul aria-label={`Recorded amendments for ${student.displayName}`}>
          {block.items.map((item) => (
            <li key={item.id}>
              <article aria-label={`Amendment ${item.id}`}>
                <AmendmentSummary amendment={item} heading="h6" />
                {item.status === 'PENDING' && (
                  <AmendmentBlockers
                    blockers={item.blockers}
                    independenceBlockers={item.independenceBlockers}
                  >
                    <fieldset disabled={!hydrated || busy}>
                      <legend>Decide this request</legend>
                      <button
                        type="button"
                        disabled={!item.canApprove}
                        onClick={() =>
                          onDecide(item.id, 'APPROVE', item.version)
                        }
                      >
                        Approve request
                      </button>
                      <button
                        type="button"
                        disabled={!item.canReject}
                        onClick={() =>
                          onDecide(item.id, 'REJECT', item.version)
                        }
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
      )}
      {open ? (
        <p role="status">
          An open request already exists for revision {latest.revision}. Someone
          must decide it before anyone can propose another correction to the
          same revision.
        </p>
      ) : block.canRequest && block.gradeId ? (
        <form method="post" onSubmit={onRequest}>
          <fieldset disabled={!hydrated || busy}>
            <legend>
              Propose a correction to revision {latest.revision} for{' '}
              {student.displayName}
            </legend>
            <input type="hidden" name="attemptId" value={latest.attemptId} />
            <label htmlFor={`amend-score-${student.personId}`}>
              Proposed score (0 to {latest.maximumScore})
            </label>
            <input
              id={`amend-score-${student.personId}`}
              name="score"
              type="number"
              min={0}
              max={latest.maximumScore}
              step={1}
              required
              defaultValue={latest.score}
            />
            <label htmlFor={`amend-feedback-${student.personId}`}>
              Proposed feedback, shown exactly as written
            </label>
            <textarea
              id={`amend-feedback-${student.personId}`}
              name="feedback"
              rows={4}
              maxLength={4000}
              defaultValue={latest.feedback}
            />
            <label htmlFor={`amend-reason-${student.personId}`}>
              Reason for the correction, at least 10 characters
            </label>
            <textarea
              id={`amend-reason-${student.personId}`}
              name="reason"
              rows={3}
              maxLength={1000}
              required
            />
            <button type="submit">Propose correction</button>
          </fieldset>
        </form>
      ) : (
        <p>
          To propose a correction, you need permission to request corrections
          and a teaching duty in this course, and you must not be enrolled in
          it. Teaching assistants can neither request nor approve corrections.
        </p>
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
              'Grading unavailable. You need a marking role and a teaching duty in this course. Sign in, then refresh.',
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
          'Change rejected. Your permission, the selected attempt, the maximum score or the draft changed, you have a conflict of interest, or the score or feedback is out of range. Refresh the page, then try again.',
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
          'This student has no clean on-time attempt yet, so there is nothing to mark.',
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
      'Draft saved for the selected attempt and the current maximum score.',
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
      'Draft updated for the selected attempt and the current maximum. Any sign-off is withdrawn because the draft changed.',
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
      'Draft signed off as shown. The student cannot see it yet. Publishing is a separate step.',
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
      "Result released to that one student. The assignment's maximum score is now fixed, and nobody can edit the published revision.",
    );
  }

  /**
   * Propose one exact correction to the revision the marker is looking at.
   *
   * The expectation sent back is the revision that was displayed, never a
   * re-read value: if the container moved since then the route refuses the
   * request instead of correcting a revision the requester did not see.
   */
  function submitAmendment(
    event: FormEvent<HTMLFormElement>,
    student: StudentRow,
  ) {
    event.preventDefault();
    const block = student.amendments;
    const latest = student.results[student.results.length - 1];
    if (!block.gradeId || !latest) return;
    const fields = new FormData(event.currentTarget);
    void act(
      () =>
        accountRequest('/api/amendments', {
          gradeId: block.gradeId!,
          expectedRevision: latest.revision,
          // The attempt is the one the published revision binds and the panel
          // displays. It is never re-selected from "the current best" attempt.
          attemptId: latest.attemptId,
          proposedScore: Number(String(fields.get('score') ?? '').trim()),
          proposedFeedback: String(fields.get('feedback') ?? ''),
          reason: String(fields.get('reason') ?? ''),
        }),
      'Correction proposed for the published revision shown. Nothing changes until a different eligible person approves it. You cannot edit the proposal.',
    );
  }

  function submitDecision(
    id: string,
    decision: 'APPROVE' | 'REJECT',
    version: number,
  ) {
    void act(
      () =>
        accountRequest(`/api/amendments/${id}/decision`, {
          decision,
          expectedVersion: version,
        }),
      decision === 'APPROVE'
        ? 'Correction approved. Aegis published the proposed attempt, score and feedback as the next revision. The maximum score is unchanged, and the audit log recorded the decision.'
        : "Correction rejected. Nothing was published. The student's mark is unchanged, and the request stays on record with its reason.",
    );
  }

  return (
    <div aria-busy={busy || loading}>
      <AccountFeedback feedback={feedback} />
      {loading && <p role="status">Loading grading…</p>}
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
                message: 'Refresh failed. Sign in, then try again.',
              }),
            )
            .finally(() => setLoading(false));
        }}
      >
        Refresh drafts
      </button>
      {!marking && !loading && (
        <p>
          <Link href="/sign-in">Sign in</Link>
        </p>
      )}

      {marking && !marking.manageable && (
        <p>
          You have no courses to mark. Marking needs a marking role and a
          teaching duty in the course, and you must not be enrolled in it.
        </p>
      )}

      {marking?.manageable && (
        <>
          <h2>Assignments to mark</h2>
          <p>{marking.draftingRequirement}</p>
          {!marking.items.length && (
            <p>Your courses have no assignments to mark.</p>
          )}
          <ul aria-label="Gradable assignments">
            {marking.items.map((assignment) => (
              <li key={assignment.id}>
                <article aria-label={`Mark ${assignment.title}`}>
                  <h3>{assignment.title}</h3>
                  <p>
                    {offeringLabel(assignment)} · {assignment.termCode}
                  </p>
                  <p>
                    <strong>Maximum score:</strong> {assignment.maxScore} ·{' '}
                    <strong>Eligibility revision:</strong>{' '}
                    {assignment.eligibilityVersion}
                  </p>
                  {assignment.resultsPublished && (
                    <p role="status">
                      A result for this assignment is published, so its maximum
                      score and deadline are fixed. You can still mark students
                      who have no published result.
                    </p>
                  )}
                  {!assignment.students.length && (
                    <p>No student has an attempt to mark yet.</p>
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
                              : 'No clean on-time attempt yet, so you cannot start a draft.'}
                          </p>
                          {student.aLaterAttemptIsNotEligible && (
                            <p>
                              A later attempt failed its scan or is still
                              pending. It does not replace the selected clean
                              attempt.
                            </p>
                          )}
                          {student.lateAttempts > 0 && (
                            <p>
                              {student.lateAttempts} attempt
                              {student.lateAttempts === 1 ? '' : 's'} arrived
                              after the deadline and cannot be marked.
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
                                        Saving this stale draft moves it to the
                                        attempt selected now
                                        {student.eligibleAttemptNumber
                                          ? ` (attempt ${student.eligibleAttemptNumber})`
                                          : ''}
                                        , not to attempt{' '}
                                        {draft.attemptNumber ?? 'unknown'}.
                                        Aegis never moves a draft without your
                                        save.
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
                                      Feedback, shown as plain text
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
                                      student.publication.publishedAt !== null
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
                                    student.publication.publishedAt !== null ||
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
                                  You cannot sign off this draft. Sign-off needs
                                  an instructor role and a draft that is up to
                                  date. Teaching assistants can write drafts but
                                  not sign them off.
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
                                      student.publication.publishedAt !==
                                        null ||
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
                                      Feedback, shown as written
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
                          <AmendmentPanel
                            student={student}
                            hydrated={hydrated}
                            busy={busy}
                            onRequest={(event) =>
                              submitAmendment(event, student)
                            }
                            onDecide={submitDecision}
                          />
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
