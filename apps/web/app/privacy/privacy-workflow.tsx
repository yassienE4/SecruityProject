'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest } from '../account-request';
import { useHydrated } from '../use-hydrated';
import { Arabic } from '../language';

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
    'Records that the person received their data. This page copies no data and grants no access.',
  ],
  [
    'ERASURE',
    'Erasure',
    "Closes access. Sessions, authenticators, recovery codes and open links end, and the person's free-text feedback becomes unreadable. The account and the academic and audit records stay.",
  ],
  [
    'RESTRICTION',
    'Restriction',
    'Stops further use of the data for the stated purpose. Nothing is deleted.',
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
  transient: 'Temporary email secrets',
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
            'Privacy requests unavailable. You need a privacy role. Sign in, then refresh.',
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
          'Request unavailable or rejected. Your permission, the account or the request changed, the deadline passed, or you are not independent of it. Refresh the page, then try again.',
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
    }, 'Request recorded as pending review. Nothing changes on the account until a different authorised person decides it.');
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
        ? 'Approval recorded with the fixed outcome for this kind of request. Completing it is a separate step.'
        : "Rejection recorded. The person's access and records are unchanged.",
    );
  }

  function complete(item: PrivacyItem) {
    void act(
      () =>
        accountRequest(`/api/privacy/requests/${item.id}/complete`, {
          expectedVersion: String(item.version),
        }),
      item.kind === 'ERASURE'
        ? 'Completed. Access to the account is closed. The person, the account and the academic and audit records stay.'
        : 'Completed. Aegis recorded the approved outcome. Kept records are unchanged.',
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
    }, 'Final discussion time recorded. The retention period starts from that time, and nobody can change it.');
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
    }, 'Extension recorded. It changes the removal date of this one profile. The general period is unchanged.');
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
            ? 'The sweep found nothing to remove. Running it again changes nothing.'
            : `Retention sweep completed. It closed ${summary.profilesClosed} expired profiles and removed ${summary.accessLog} access-log rows, ${summary.auditEvents} audit rows, ${summary.actionTokens} expired links and ${summary.deliverySecrets} temporary email secrets. Academic records were not touched.`,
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
      {loading && <p role="status">Loading privacy requests…</p>}
      <button
        type="button"
        disabled={busy || loading}
        onClick={() => void act(() => Promise.resolve(), 'Refreshed.')}
      >
        Refresh requests
      </button>
      {!queue && !loading && (
        <p>
          <Link href="/sign-in">Sign in</Link>
        </p>
      )}

      {queue && (
        <>
          <h2>Record a verified rights request</h2>
          <p>
            Record only the kind of request, how you recognised the person and
            the channel you used. Do not enter notes, case details or identity
            documents. The form has no field for them, and the server refuses
            extra fields.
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
                An unknown email gets the same refusal as any other problem, so
                the form does not reveal which accounts exist.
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
                Each kind of request has one fixed outcome. The server sets it.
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
            <p>You can review requests but not record new ones.</p>
          )}

          <h2>Request queue</h2>
          <p>
            The server checks your permission again when you click. The officer
            who recorded an access request may decide it. Erasure and
            restriction need a reviewer who is neither the person nor the
            officer who recorded it.
          </p>
          {!queue.items.length && <p>No privacy requests to show.</p>}
          {queue.items.map((item) => (
            <article
              key={item.id}
              className="privacy-request"
              aria-label={`Privacy request ${item.id}`}
            >
              <h3>
                {item.kind} · {item.status}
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
                      This request ends or restricts use of the data, so a
                      reviewer who is neither the person nor the recording
                      officer must decide it.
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
                  Academic and audit records are unchanged.
                </p>
              )}
            </article>
          ))}
        </>
      )}

      {retention && (
        <>
          <h2>Retention</h2>
          <p>
            These are the retention periods. Each has an approved upper limit.
            You can shorten a period, but the database refuses to lengthen one.
            Aegis removes an evaluator profile only after its recorded final
            discussion, or later if the profile has an extension.
          </p>
          <Arabic>
            هذه مدد الاحتفاظ، ولكل منها حد أعلى معتمد. يمكن تقصير المدة وترفض
            قاعدة البيانات إطالتها. لا يُزال ملف المُقيِّم إلا بعد المناقشة
            النهائية المسجّلة، أو لاحقًا إذا كان له تمديد.
          </Arabic>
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
            One short row for each closed profile or each sweep that removed
            rows, with a kind, a count, a period and a time. Restores use these
            rows to remove the same data again. They do not prove that any
            backup was checked.
          </p>
          {!retention.evidence.length && <p>No retention records yet.</p>}
          {retention.evidence.length > 0 && (
            <ul aria-label="Retention reconciliation records">
              {retention.evidence.map((row) => (
                <li key={row.id}>
                  {row.kind} · {row.affected} affected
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
            <p>There are more records than this page shows.</p>
          )}

          <h2>Evaluator profile lifecycle</h2>
          <p>
            The retention period starts at the recorded final assessed
            discussion. Once set, nobody can change that time. To keep a profile
            longer, record an extension with a reason.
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
                One extension can last up to about 9 months and must end in the
                future. It does not change the general period.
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

          <h3>Run the retention sweep now</h3>
          <p>
            This runs the same clean-up the server runs on its own timer, up to
            200 rows per category. Running it twice is safe. The second run
            removes nothing.
          </p>
          <button
            type="button"
            disabled={busy || !retention.canOperate}
            onClick={runRetention}
          >
            Run retention sweep
          </button>
          {!retention.canOperate && (
            <p>
              You can read the retention status but cannot run the sweep or
              record an extension.
            </p>
          )}
        </>
      )}
    </div>
  );
}
