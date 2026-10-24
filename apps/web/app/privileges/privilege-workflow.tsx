'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest } from '../account-request';

type Catalog = {
  policyVersion: number;
  roles: { code: string; family: string }[];
  scopes: { scopeType: string; scopeId: string; label: string }[];
  accounts: { id: string; displayName: string }[];
};
type PrivilegeRequest = {
  id: string;
  targetUserId: string;
  requesterUserId: string;
  roleCode: string;
  scopeType: string;
  scopeId: string;
  expiresAt: string;
  policyVersion: number;
  version: number;
  status: string;
};

export function PrivilegeWorkflow() {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [items, setItems] = useState<PrivilegeRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const submitting = useRef(false);

  async function load(signal?: AbortSignal) {
    const options = {
      cache: 'no-store' as const,
      credentials: 'same-origin' as const,
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
    };
    const [metadata, requests] = await Promise.all([
      fetch('/api/privileges', options),
      fetch('/api/privileges/requests', options),
    ]);
    if (!metadata.ok || !requests.ok) throw new Error('Unavailable');
    const nextCatalog: Catalog = await metadata.json();
    const nextRequests: { items: PrivilegeRequest[] } = await requests.json();
    if (!signal?.aborted) {
      setCatalog(nextCatalog);
      setItems(nextRequests.items);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal)
      .catch(() => {
        if (!controller.signal.aborted)
          setFeedback({
            kind: 'error',
            message:
              'Access unavailable. Sign in with MFA and current delegated authority, then refresh.',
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
      setCatalog(null);
      setItems([]);
      await load();
      setFeedback({ kind: 'success', message });
    } catch {
      setCatalog(null);
      setItems([]);
      setFeedback({
        kind: 'error',
        message:
          'Request unavailable or rejected. Authority, independence, scope, expiry or version may have changed. Refresh before trying again; no success is assumed.',
      });
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!catalog) return;
    const fields = new FormData(event.currentTarget);
    const scope = catalog.scopes[Number(fields.get('scope'))];
    if (!scope) return;
    const expiry = new Date(String(fields.get('expiresAt')));
    if (!Number.isFinite(expiry.getTime())) return;
    void act(
      () =>
        accountRequest('/api/privileges/requests', {
          targetUserId: String(fields.get('targetUserId')),
          roleCode: String(fields.get('roleCode')),
          scopeType: scope.scopeType,
          scopeId: scope.scopeId,
          expiresAt: expiry.toISOString(),
          policyVersion: String(catalog.policyVersion),
        }),
      'Immutable request recorded. An independent eligible person must review it.',
    );
  }

  return (
    <div aria-busy={busy || loading}>
      <AccountFeedback feedback={feedback} />
      {loading && <p role="status">Loading current delegated authority…</p>}
      <button
        type="button"
        disabled={busy || loading}
        onClick={() =>
          void act(
            () => Promise.resolve(),
            'Current policy and request status refreshed.',
          )
        }
      >
        Refresh current authority and requests
      </button>
      {!catalog && !loading && (
        <p>
          <Link href="/sign-in">Sign in with MFA</Link>
        </p>
      )}
      {catalog && (
        <>
          <h2>Request a privilege</h2>
          <p>
            Policy version {catalog.policyVersion}. The server rechecks all
            authority at commit. Payloads cannot be edited after submission.
          </p>
          <form onSubmit={submit}>
            <fieldset disabled={busy}>
              <legend>Immutable role and scope payload</legend>
              <label htmlFor="privilege-target">Target account</label>
              <input
                id="privilege-target"
                name="targetUserId"
                required
                list="privilege-known-accounts"
                aria-describedby="privilege-target-help"
              />
              <p id="privilege-target-help">
                Enter the exact known account ID from the approved synthetic
                setup. Scoped authority does not expose a university-wide
                account directory.
              </p>
              <datalist id="privilege-known-accounts">
                {catalog.accounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.displayName} — {account.id}
                  </option>
                ))}
              </datalist>
              <label htmlFor="privilege-role">Role</label>
              <select id="privilege-role" name="roleCode" required>
                <option value="">Choose a role</option>
                {catalog.roles.map((role) => (
                  <option key={role.code} value={role.code}>
                    {role.code} ({role.family})
                  </option>
                ))}
              </select>
              <label htmlFor="privilege-scope">Scope</label>
              <select id="privilege-scope" name="scope" required>
                <option value="">Choose a scope</option>
                {catalog.scopes.map((scope, index) => (
                  <option
                    key={`${scope.scopeType}:${scope.scopeId}`}
                    value={index}
                  >
                    {scope.label} ({scope.scopeType})
                  </option>
                ))}
              </select>
              <label htmlFor="privilege-expiry">
                Request expiry (your local time)
              </label>
              <input
                id="privilege-expiry"
                name="expiresAt"
                type="datetime-local"
                required
                aria-describedby="privilege-expiry-help"
              />
              <p id="privilege-expiry-help">
                Choose a future review deadline within the server policy limit.
                Expired requests cannot be approved.
              </p>
              <button type="submit">Submit immutable request</button>
            </fieldset>
          </form>
          <h2>Requests and review</h2>
          <p>
            Review the exact target, role, scope, expiry and policy version. An
            available button is not proof of eligibility; Nest authorizes every
            decision.
          </p>
          {!items.length && <p>No visible requests.</p>}
          {items.map((item) => (
            <article
              key={item.id}
              className="privilege-request"
              aria-label={`Request ${item.id}`}
            >
              <h3>
                {item.roleCode} — {item.status}
              </h3>
              <dl>
                <dt>Request</dt>
                <dd>{item.id}</dd>
                <dt>Target account</dt>
                <dd>{item.targetUserId}</dd>
                <dt>Requester account</dt>
                <dd>{item.requesterUserId}</dd>
                <dt>Scope</dt>
                <dd>
                  {item.scopeType} / {item.scopeId}
                </dd>
                <dt>Review deadline</dt>
                <dd>
                  <time dateTime={item.expiresAt}>{item.expiresAt}</time>
                </dd>
                <dt>Expected versions</dt>
                <dd>
                  Request {item.version}; policy {item.policyVersion}
                </dd>
              </dl>
              {item.status === 'PENDING' && (
                <fieldset disabled={busy}>
                  <legend>Decide this exact request</legend>
                  {(['APPROVE', 'DENY'] as const).map((decision) => (
                    <button
                      key={decision}
                      type="button"
                      onClick={() =>
                        void act(
                          () =>
                            accountRequest(
                              `/api/privileges/requests/${item.id}/decision`,
                              {
                                decision,
                                expectedVersion: String(item.version),
                                policyVersion: String(item.policyVersion),
                              },
                            ),
                          `${decision === 'APPROVE' ? 'Approval' : 'Denial'} recorded for the exact request.`,
                        )
                      }
                    >
                      {decision === 'APPROVE'
                        ? 'Approve exact request'
                        : 'Deny exact request'}
                    </button>
                  ))}
                </fieldset>
              )}
            </article>
          ))}
        </>
      )}
    </div>
  );
}
