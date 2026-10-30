'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest } from '../account-request';
import { useHydrated } from '../use-hydrated';

type Outcome = 'ACCESS' | 'ERASURE' | 'RESTRICTION';

type PrivacyItem = {
  id: string;
  kind: Outcome;
  status: string;
  outcome: string | null;
  version: number;
  requestedAt: string;
  expiresAt: string;
  decidedAt: string | null;
  completedAt: string | null;
  verificationMethod: string;
  channel: string;
  effect: string;
};

type Queue = {
  items: PrivacyItem[];
  truncated: boolean;
  canRecord: boolean;
  canReview: boolean;
  canOperateRetention: boolean;
};

type RetentionStatus = {
  periods: Record<string, number>;
  profilesAwaitingRemoval: number;
  profilesRemoved: number;
  evidence: {
    id: string;
    kind: string;
    period: string | null;
    affected: number;
    occurredAt: string;
  }[];
  nextCursor: string | null;
  canOperate: boolean;
};

type RetentionSummary = {
  batchId: string;
  now: string;
  accessLog: number;
  auditEvents: number;
  actionTokens: number;
  deliverySecrets: number;
  profilesClosed: number;
  noop: boolean;
};

const kinds: [Outcome, string, string][] = [
  [
    'ACCESS',
    'Access',
    'Records that the request was answered by disclosure. Nothing is copied into this workflow and no new access is granted.',
  ],
  [
    'ERASURE',
    'Erasure',
    'Closes access only: sessions, factors, recovery codes and outstanding links end. The account, the person and every retained academic, revision and audit row stay.',
  ],
  [
    'RESTRICTION',
    'Restriction',
    'Stops further processing for the stated purpose while retained history stays in place; it is not a deletion.',
  ],
];

const verificationMethods = [
  ['IN_PERSON', 'Recognised in person at a staffed desk'],
  ['TELEPHONE_CALLBACK', 'Callback to a number already on record'],
  ['WRITTEN_CHANNEL', 'Reply through a channel already on record'],
] as const;

const channels = [
  ['UNIVERSITY_EMAIL', 'University email already on record'],
  ['REGISTRY_TELEPHONE', 'Registry telephone number already on record'],
  ['DEPARTMENT_OFFICE', 'Department office'],
  ['IN_PERSON_DESK', 'In-person support desk'],
] as const;

const extensionReasons = [
  ['ASSESSMENT_DISCUSSION', 'Assessment discussion still in progress'],
  ['APPEAL_WINDOW', 'An appeal window is open'],
  ['STUDENT_REQUEST', 'The person asked for the profile to stay longer'],
  ['INCIDENT_REVIEW', 'An incident review needs the profile'],
] as const;

const periodLabels: Record<string, string> = {
  'access-log': 'Access log',
  'audit-event': 'Audit events',
  'evaluator-profile': 'Evaluator profile after final discussion',
  transient: 'Transient delivery material',
};

function instant(value: string) {
  return new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(new Date(value));
}

export function PrivacyWorkflow() {
  const hydrated = useHydrated();
  const [queue, setQueue] = useState<Queue | null>(null);
  const [retention, setRetention] = useState<RetentionStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const submitting = useRef(false);

  async function load() {
    const [requests, status] = await Promise.all([
      fetch('/api/privacy/requests', {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: AbortSignal.timeout(15000),
      }),
      fetch('/api/privacy/retention', {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: AbortSignal.timeout(15000),
      }),
    ]);
    // A reader without governance authority gets the same generic failure on
    // both surfaces; nothing is shown when authorization cannot be established.
    if (!requests.ok || !status.ok) throw new Error('Unavailable');
    return {
      queue: (await requests.json()) as Queue,
      retention: (await status.json()) as RetentionStatus,
    };
  }

  useEffect(() => {
    let cancelled = false;
    void load()
      .then(({ queue: nextQueue, retention: nextRetention }) => {
        if (cancelled) return;
        setQueue(nextQueue);
        setRetention(nextRetention);
      })
      .catch(() => {
        if (cancelled) return;
        setQueue(null);
        setRetention(null);
        setFeedback({
          kind: 'error',
          message:
            'Privacy access unavailable. Sign in with MFA and a current privacy duty, then refresh. Nothing is shown when authorization cannot be established.',
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function act(operation: () => Promise<unknown>, message: string) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await operation();
      const next = await load();
      setQueue(next.queue);
      setRetention(next.retention);
      if (message) setFeedback({ kind: 'success', message });
    } catch {
      setQueue(null);
      setRetention(null);
      setFeedback({
        kind: 'error',
        message:
          'Request unavailable or rejected. Your authority, the independence rule, the account state, the handling window or the version may have changed. Refresh before retrying; no success is assumed.',
      });
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  function submitRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void act(async () => {
      await accountRequest('/api/privacy/requests', {
        accountEmail: String(fields.get('accountEmail')),
        kind: String(fields.get('kind')),
        verificationMethod: String(fields.get('verificationMethod')),
        channel: String(fields.get('channel')),
      });
      form.reset();
    }, 'Request recorded as pending review. It changes nothing about the account until a different authorised person records a decision.');
  }

  function decide(item: PrivacyItem, decision: 'APPROVE' | 'REJECT') {
    void act(
      () =>
        accountRequest(`/api/privacy/requests/${item.id}/decision`, {
          decision,
          expectedVersion: String(item.version),
          expectedStatus: 'PENDING_REVIEW',
        }),
      decision === 'APPROVE'
        ? 'Approval recorded with the fixed outcome for this kind. Completion is a separate, recorded step.'
        : 'Rejection recorded. The subject’s access and every retained row are unchanged.',
    );
  }

  function complete(item: PrivacyItem) {
    void act(
      () =>
        accountRequest(`/api/privacy/requests/${item.id}/complete`, {
          expectedVersion: String(item.version),
        }),
      item.kind === 'ERASURE'
        ? 'Completed. Access to the account is closed; the person, the account row and every retained academic, revision and audit row remain.'
        : 'Completed. The approved outcome is recorded; retained history is unchanged.',
    );
  }

  function submitDiscussion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void act(async () => {
      await accountRequest('/api/privacy/profiles/discussion', {
        accountEmail: String(fields.get('accountEmail')),
        finalDiscussionAt: new Date(
          String(fields.get('finalDiscussionAt')),
        ).toISOString(),
      });
      form.reset();
    }, 'Final discussion instant recorded. The retention clock starts from that instant and cannot be re-dated.');
  }

  function submitExtension(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void act(async () => {
      await accountRequest('/api/privacy/retention/extensions', {
        accountEmail: String(fields.get('accountEmail')),
        extendedUntil: new Date(
          String(fields.get('extendedUntil')),
        ).toISOString(),
        reason: String(fields.get('reason')),
      });
      form.reset();
    }, 'Individual extension recorded. It moves one profile’s removal instant; the global period is unchanged.');
  }

  function runRetention() {
    void act(
      async () => {
        const summary = (await accountRequest('/api/privacy/retention/run', {
          batch: '200',
        })) as RetentionSummary;
        setFeedback({
          kind: 'success',
          message: summary.noop
            ? 'The bounded sweep found nothing to reclaim. A second run over the same window is observably a no-op.'
            : `Bounded sweep completed: ${summary.profilesClosed} profile access closures, ${summary.accessLog} access-log rows, ${summary.auditEvents} audit rows, ${summary.actionTokens} expired tokens and ${summary.deliverySecrets} transient secrets reclaimed. No academic history was touched.`,
        });
      },
      // The summary above is the message for this operation; `act` must not
      // overwrite it with a generic one after the refresh.
      '',
    );
  }

  const mustChangeReviewer = (item: PrivacyItem) =>
    item.kind === 'ERASURE' || item.kind === 'RESTRICTION';

  return (
    <div aria-busy={busy || loading}>
      <AccountFeedback feedback={feedback} />
      {loading && <p role="status">Loading your current privacy authority…</p>}
      <button
        type="button"
        disabled={busy || loading}
        onClick={() => void act(() => Promise.resolve(), 'Refreshed.')}
      >
        Refresh requests and retention status
      </button>
      {!queue && !loading && (
        <p>
          <Link href="/sign-in">Sign in with MFA</Link>
        </p>
      )}

      {queue && (
        <>
          <h2>Record a verified rights request</h2>
          <p>
            Only the kind, how the person was recognised and through which
            pre-established channel. Do not enter a note, a case narrative or an
            identity document; the server rejects any extra field, and there is
            no column that could hold one.
          </p>
          <form
            method="post"
            onSubmit={submitRequest}
            aria-label="Record a verified rights request"
          >
            <fieldset disabled={!hydrated || busy}>
              <legend>Verified request metadata</legend>
              <label htmlFor="privacy-email">Account email</label>
              <input
                id="privacy-email"
                name="accountEmail"
                type="email"
                required
                autoComplete="off"
                aria-describedby="privacy-email-help"
              />
              <p id="privacy-email-help">
                Unknown accounts answer the same generic denial, so the form
                cannot enumerate accounts.
              </p>
              <label htmlFor="privacy-kind">Requested right</label>
              <select
                id="privacy-kind"
                name="kind"
                required
                aria-describedby="privacy-kind-help"
              >
                <option value="">Choose the requested right</option>
                {kinds.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <p id="privacy-kind-help">
                Each kind has exactly one outcome; the outcome is derived by the
                server and cannot be chosen here.
              </p>
              <label htmlFor="privacy-method">
                How the person was recognised
              </label>
              <select id="privacy-method" name="verificationMethod" required>
                <option value="">Choose a verification method</option>
                {verificationMethods.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <label htmlFor="privacy-channel">
                Pre-established channel already on record
              </label>
              <select id="privacy-channel" name="channel" required>
                <option value="">Choose a channel</option>
                {channels.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <button type="submit" disabled={!queue.canRecord}>
                Record request
              </button>
            </fieldset>
          </form>
          {!queue.canRecord && (
            <p>
              Your current duty can review requests but cannot record new ones.
            </p>
          )}

          <h2>Request queue</h2>
          <p>
            A visible button is not proof of eligibility: Nest re-reads your
            exact grant, the subject and recorder identities and the version in
            the committing transaction. A disclosure-only request may be decided
            by the officer who recorded it; erasure and restriction need a
            reviewer who is neither the subject nor the recorder.
          </p>
          {!queue.items.length && <p>No visible privacy requests.</p>}
          {queue.items.map((item) => (
            <article
              key={item.id}
              className="privacy-request"
              aria-label={`Privacy request ${item.id}`}
            >
              <h3>
                {item.kind} — {item.status}
                {item.outcome ? ` (${item.outcome})` : ''}
              </h3>
              <dl>
                <dt>Request</dt>
                <dd>{item.id}</dd>
                <dt>Verification method</dt>
                <dd>{item.verificationMethod}</dd>
                <dt>Channel</dt>
                <dd>{item.channel}</dd>
                <dt>Requested</dt>
                <dd>
                  <time dateTime={item.requestedAt}>
                    {instant(item.requestedAt)}
                  </time>{' '}
                  (UTC)
                </dd>
                <dt>Handling deadline</dt>
                <dd>
                  <time dateTime={item.expiresAt}>
                    {instant(item.expiresAt)}
                  </time>{' '}
                  (UTC)
                </dd>
                <dt>Expected version</dt>
                <dd>{item.version}</dd>
                <dt>What this kind does</dt>
                <dd>{item.effect}</dd>
              </dl>
              {item.status === 'PENDING_REVIEW' && (
                <fieldset disabled={busy}>
                  <legend>Decide this request</legend>
                  {mustChangeReviewer(item) && (
                    <p>
                      This kind ends or restricts processing, so it needs a
                      reviewer who is neither the subject nor the recording
                      officer. A decision by either is refused.
                    </p>
                  )}
                  {(['APPROVE', 'REJECT'] as const).map((decision) => (
                    <button
                      key={decision}
                      type="button"
                      disabled={!queue.canReview}
                      onClick={() => decide(item, decision)}
                    >
                      {decision === 'APPROVE'
                        ? 'Approve with the fixed outcome'
                        : 'Reject request'}
                    </button>
                  ))}
                </fieldset>
              )}
              {item.status === 'APPROVED' && (
                <button
                  type="button"
                  disabled={busy || !queue.canReview}
                  onClick={() => complete(item)}
                >
                  {item.kind === 'ERASURE'
                    ? 'Complete: close access only'
                    : 'Complete the approved outcome'}
                </button>
              )}
              {(item.status === 'COMPLETED' ||
                item.status === 'REJECTED' ||
                item.status === 'EXPIRED') && (
                <p>
                  Closed.{' '}
                  {item.completedAt
                    ? `Completed ${instant(item.completedAt)} (UTC). `
                    : ''}
                  Retained academic, revision and audit history is unchanged.
                </p>
              )}
            </article>
          ))}
        </>
      )}

      {retention && (
        <>
          <h2>Retention configuration and evidence</h2>
          <p>
            These are the configured periods, each bounded by an approved
            ceiling. Shortening is allowed; lengthening is refused by the
            database. A profile record is only removed after the recorded final
            discussion, or later if an individual extension exists.
          </p>
          <p lang="ar" dir="rtl">
            هذه هي المدد المضبوطة، وكل منها محدود بحد أعلى معتمد. يُسمح بالتقصير
            وترفض قاعدة البيانات الإطالة. ولا يُزال سجل الملف إلا بعد المناقشة
            النهائية المسجّلة، أو لاحقاً عند وجود تمديد فردي.
          </p>
          <dl>
            {Object.entries(retention.periods).map(([name, days]) => (
              <div key={name}>
                <dt>{periodLabels[name] ?? name}</dt>
                <dd>{days} days</dd>
              </div>
            ))}
            <div>
              <dt>Profiles waiting for removal</dt>
              <dd>{retention.profilesAwaitingRemoval}</dd>
            </div>
            <div>
              <dt>Profiles already removed</dt>
              <dd>{retention.profilesRemoved}</dd>
            </div>
          </dl>

          <h3>Recent reconciliation records</h3>
          <p>
            One minimised row per decided profile or per sweep batch that
            reclaimed rows: a kind, a count, a period name and an instant. It is
            the hand-off for later backup/export/restore reconciliation; it does
            not claim that any backup was verified.
          </p>
          {!retention.evidence.length && (
            <p>No retention or closure evidence recorded yet.</p>
          )}
          {retention.evidence.length > 0 && (
            <ul aria-label="Retention reconciliation records">
              {retention.evidence.map((row) => (
                <li key={row.id}>
                  {row.kind} — {row.affected} affected
                  {row.period ? ` (${row.period})` : ''} at{' '}
                  <time dateTime={row.occurredAt}>
                    {instant(row.occurredAt)}
                  </time>{' '}
                  (UTC)
                </li>
              ))}
            </ul>
          )}
          {retention.nextCursor && (
            <p>
              More evidence exists than fits on this page. The cursor continues
              the same bounded window; it never widens scope.
            </p>
          )}

          <h2>Evaluator profile lifecycle</h2>
          <p>
            The clock starts from the recorded final assessed discussion, never
            from sign-up or from looking at the row. The instant is immutable
            once set; keeping a profile longer needs an explicit, individually
            bounded extension with a recorded reason.
          </p>
          <form
            method="post"
            onSubmit={submitDiscussion}
            aria-label="Record a final assessed discussion"
          >
            <fieldset disabled={!hydrated || busy}>
              <legend>Record the final assessed discussion</legend>
              <label htmlFor="discussion-email">Evaluator account email</label>
              <input
                id="discussion-email"
                name="accountEmail"
                type="email"
                required
                autoComplete="off"
              />
              <label htmlFor="discussion-instant">
                Final discussion instant (UTC)
              </label>
              <input
                id="discussion-instant"
                name="finalDiscussionAt"
                type="datetime-local"
                required
              />
              <button type="submit" disabled={!queue?.canRecord}>
                Record discussion instant
              </button>
            </fieldset>
          </form>
          <form
            method="post"
            onSubmit={submitExtension}
            aria-label="Extend one profile’s retention"
          >
            <fieldset disabled={!hydrated || busy}>
              <legend>Extend one profile explicitly</legend>
              <label htmlFor="extension-email">Evaluator account email</label>
              <input
                id="extension-email"
                name="accountEmail"
                type="email"
                required
                autoComplete="off"
              />
              <label htmlFor="extension-until">Retain until (UTC)</label>
              <input
                id="extension-until"
                name="extendedUntil"
                type="datetime-local"
                required
                aria-describedby="extension-until-help"
              />
              <p id="extension-until-help">
                A single decision is bounded to about nine months and must be in
                the future. It never changes the global period.
              </p>
              <label htmlFor="extension-reason">Recorded reason</label>
              <select id="extension-reason" name="reason" required>
                <option value="">Choose a reason</option>
                {extensionReasons.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <button type="submit" disabled={!retention.canOperate}>
                Record extension
              </button>
            </fieldset>
          </form>

          <h3>Run the bounded sweep now</h3>
          <p>
            The same sweep the worker runs on its own timer, bounded to 200 rows
            per category. It is idempotent and safe to run twice: the second run
            over the same window reclaims nothing and reports a no-op. An
            operator-triggered run does not create a persistent external
            schedule.
          </p>
          <button
            type="button"
            disabled={busy || !retention.canOperate}
            onClick={runRetention}
          >
            Run bounded retention sweep
          </button>
          {!retention.canOperate && (
            <p>
              Your current duty can read retention status but cannot operate the
              sweep or record an extension.
            </p>
          )}
        </>
      )}
    </div>
  );
}
