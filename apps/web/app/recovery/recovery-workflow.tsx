'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest } from '../account-request';

type RecoveryItem = {
  id: string;
  status: string;
  privileged: boolean;
  version: number;
  requestedAt: string;
  expiresAt: string;
  verificationMethod: string;
  channel: string;
};
type Queue = {
  items: RecoveryItem[];
  canApprove: boolean;
  canSuspend: boolean;
  canClose: boolean;
};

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
const reasons = [
  ['ACADEMIC_OFFENCE', 'Academic offence'],
  ['SECURITY_INCIDENT', 'Security incident'],
  ['USER_REQUEST', 'User request'],
  ['STUDENT_WITHDRAWAL', 'Student withdrawal'],
  ['STAFF_DEPARTURE', 'Staff departure'],
] as const;
const lifecycleStatuses = [
  'INVITED',
  'ACTIVE',
  'SUSPENDED',
  'RECOVERY_HOLD',
  'CLOSED',
] as const;

export function RecoveryWorkflow() {
  const [queue, setQueue] = useState<Queue | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const submitting = useRef(false);

  async function load(signal?: AbortSignal) {
    const response = await fetch('/api/recovery/requests', {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('Unavailable');
    const next: Queue = await response.json();
    if (!signal?.aborted) setQueue(next);
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal)
      .catch(() => {
        if (!controller.signal.aborted)
          setFeedback({
            kind: 'error',
            message:
              'Access unavailable. Sign in with MFA and current support or security authority, then refresh.',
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
      setQueue(null);
      await load();
      setFeedback({ kind: 'success', message });
    } catch {
      setQueue(null);
      setFeedback({
        kind: 'error',
        message:
          'Request unavailable or rejected. Authority, independence, account state, expiry or version may have changed. Refresh before trying again; no success is assumed.',
      });
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  function refresh() {
    void act(
      () => Promise.resolve(),
      'Current authority and recovery queue refreshed.',
    );
  }

  function submitRecovery(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const form = event.currentTarget;
    void act(async () => {
      await accountRequest('/api/recovery/requests', {
        accountEmail: String(fields.get('accountEmail')),
        verificationMethod: String(fields.get('verificationMethod')),
        channel: String(fields.get('channel')),
      });
      form.reset();
    }, 'Known-person verification recorded. Ordinary recovery is now restricted until a fresh password and fresh MFA complete; privileged recovery needs an independent approver.');
  }

  function submitLifecycle(
    event: FormEvent<HTMLFormElement>,
    action: 'suspend' | 'close',
  ) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const form = event.currentTarget;
    void act(
      async () => {
        await accountRequest(`/api/accounts/lifecycle/${action}`, {
          accountEmail: String(fields.get('accountEmail')),
          reason: String(fields.get('reason')),
          expectedStatus: String(fields.get('expectedStatus')),
        });
        form.reset();
      },
      `${action === 'suspend' ? 'Suspension' : 'Closure'} recorded. Sessions, factors, codes and pending requests end immediately; retained academic history is untouched.`,
    );
  }

  return (
    <div aria-busy={busy || loading}>
      <AccountFeedback feedback={feedback} />
      {loading && <p role="status">Loading the recovery queue…</p>}
      <button type="button" disabled={busy || loading} onClick={refresh}>
        Refresh current authority and recovery queue
      </button>
      {!queue && !loading && (
        <p>
          <Link href="/sign-in">Sign in with MFA</Link>
        </p>
      )}
      {queue && (
        <>
          <h2>Record known-person verification</h2>
          <p>
            Describe only which pre-established channel was used and how the
            person was recognised. Do not enter or upload identity documents,
            case notes or free text; the server rejects any extra field.
          </p>
          <form
            onSubmit={submitRecovery}
            aria-label="Record known-person verification"
          >
            <fieldset disabled={busy}>
              <legend>Known-person verification metadata</legend>
              <label htmlFor="recovery-email">Account email</label>
              <input
                id="recovery-email"
                name="accountEmail"
                type="email"
                required
                autoComplete="off"
                aria-describedby="recovery-email-help"
              />
              <p id="recovery-email-help">
                The exact account the person already uses. Unknown and closed
                accounts answer the same generic denial so the form cannot
                enumerate accounts.
              </p>
              <label htmlFor="recovery-method">
                How the person was recognised
              </label>
              <select id="recovery-method" name="verificationMethod" required>
                <option value="">Choose a verification method</option>
                {verificationMethods.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <label htmlFor="recovery-channel">
                Pre-established channel already on record
              </label>
              <select id="recovery-channel" name="channel" required>
                <option value="">Choose a channel</option>
                {channels.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <button type="submit">Record known-person verification</button>
            </fieldset>
          </form>

          <h2>Account lifecycle</h2>
          <p>
            Suspension ends access immediately. Closure removes access only: the
            account, its person and retained academic history stay in place.
          </p>
          {(['suspend', 'close'] as const).map((action) => (
            <form
              key={action}
              onSubmit={(event) => submitLifecycle(event, action)}
              aria-label={
                action === 'suspend' ? 'Suspend an account' : 'Close an account'
              }
            >
              <fieldset disabled={busy}>
                <legend>
                  {action === 'suspend'
                    ? 'Suspend an account'
                    : 'Close an account'}
                </legend>
                <label htmlFor={`lifecycle-${action}-email`}>
                  Account email
                </label>
                <input
                  id={`lifecycle-${action}-email`}
                  name="accountEmail"
                  type="email"
                  required
                  autoComplete="off"
                />
                <label htmlFor={`lifecycle-${action}-reason`}>Reason</label>
                <select
                  id={`lifecycle-${action}-reason`}
                  name="reason"
                  required
                >
                  <option value="">Choose a recorded reason</option>
                  {reasons.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
                <label htmlFor={`lifecycle-${action}-status`}>
                  Current status you expect
                </label>
                <select
                  id={`lifecycle-${action}-status`}
                  name="expectedStatus"
                  required
                  aria-describedby={`lifecycle-${action}-status-help`}
                >
                  <option value="">Choose the current status</option>
                  {lifecycleStatuses.map((status) => (
                    <option key={status} value={status}>
                      {status}
                    </option>
                  ))}
                </select>
                <p id={`lifecycle-${action}-status-help`}>
                  A stale expectation is rejected rather than applied, so two
                  officers cannot silently overwrite each other.
                </p>
                <button type="submit">
                  {action === 'suspend'
                    ? 'Suspend this account'
                    : 'Close this account'}
                </button>
              </fieldset>
            </form>
          ))}

          <h2>Recovery queue</h2>
          <p>
            An available button is not proof of eligibility; Nest authorises
            every decision and re-reads the exact grant at commit. A held
            request means no independent authority exists and cannot be released
            here.
          </p>
          {!queue.items.length && <p>No visible recovery requests.</p>}
          {queue.items.map((item) => (
            <article
              key={item.id}
              className="recovery-request"
              aria-label={`Recovery request ${item.id}`}
            >
              <h3>
                {item.status}
                {item.privileged ? ' — privileged' : ' — ordinary'}
              </h3>
              <dl>
                <dt>Request</dt>
                <dd>{item.id}</dd>
                <dt>Verification method</dt>
                <dd>{item.verificationMethod}</dd>
                <dt>Channel</dt>
                <dd>{item.channel}</dd>
                <dt>Recorded</dt>
                <dd>
                  <time dateTime={item.requestedAt}>{item.requestedAt}</time>
                </dd>
                <dt>Approval and completion deadline</dt>
                <dd>
                  <time dateTime={item.expiresAt}>{item.expiresAt}</time>
                </dd>
                <dt>Expected version</dt>
                <dd>{item.version}</dd>
              </dl>
              {item.privileged &&
                item.status === 'PENDING_APPROVAL' &&
                queue.canApprove && (
                  <fieldset disabled={busy}>
                    <legend>Decide this exact privileged recovery</legend>
                    {(['APPROVE', 'REJECT'] as const).map((decision) => (
                      <button
                        key={decision}
                        type="button"
                        onClick={() =>
                          void act(
                            () =>
                              accountRequest(
                                `/api/recovery/requests/${item.id}/decision`,
                                {
                                  decision,
                                  expectedVersion: String(item.version),
                                  expectedStatus: item.status,
                                },
                              ),
                            `${decision === 'APPROVE' ? 'Approval' : 'Rejection'} recorded for the exact recovery request.`,
                          )
                        }
                      >
                        {decision === 'APPROVE'
                          ? 'Approve exact recovery'
                          : 'Reject exact recovery'}
                      </button>
                    ))}
                  </fieldset>
                )}
              {item.status === 'HELD' && (
                <p>
                  Held: no independent, currently authorised approver was
                  available. A new attempt requires real authority; there is no
                  solo release.
                </p>
              )}
            </article>
          ))}
        </>
      )}
    </div>
  );
}
