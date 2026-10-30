'use client';

import { useEffect, useRef, useState } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';

type Status = 'queued' | 'sent' | 'expired' | 'revoked' | 'failed';
type Notification = {
  id: string;
  kind: string;
  status: Status;
  attempts: number;
  reason: string | null;
  createdAt: string;
  finishedAt: string | null;
  secretRetained: boolean;
};
type Page = {
  items: Notification[];
  nextCursor: string | null;
  counts: Record<Status, number>;
  canRetry: boolean;
};

function instant(value: string) {
  return new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(new Date(value));
}

const statuses: Status[] = ['queued', 'sent', 'expired', 'revoked', 'failed'];

/**
 * Read-only delivery status. Every request is a GET through the fixed proxy
 * allowlist; the component cannot mutate, resend or reveal anything, which is
 * why a denied read is reported as an error rather than an empty queue.
 */
export function NotificationStatus() {
  const [page, setPage] = useState<Page | null>(null);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const busy = useRef(false);

  async function load(
    path = '/api/security/notifications',
    signal?: AbortSignal,
  ) {
    const response = await fetch(path, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('Unavailable');
    return (await response.json()) as Page;
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(undefined, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setPage(next);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setPage(null);
        setFeedback({
          kind: 'error',
          message:
            'Delivery status unavailable. Sign in with MFA and current security-event read authority, then refresh. Nothing is shown when authorization cannot be established.',
        });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  async function more() {
    if (!page?.nextCursor || busy.current) return;
    busy.current = true;
    setFeedback(null);
    try {
      const next = await load(
        `/api/security/notifications?cursor=${encodeURIComponent(page.nextCursor)}`,
      );
      setPage({ ...next, items: [...page.items, ...next.items] });
    } catch {
      setFeedback({
        kind: 'error',
        message:
          'Next page unavailable. Authority or the pagination window may have changed; refresh before trying again.',
      });
    } finally {
      busy.current = false;
    }
  }

  if (loading)
    return (
      <p role="status" aria-live="polite">
        Loading delivery status…
      </p>
    );

  return (
    <div className="notification-status">
      <AccountFeedback feedback={feedback} />
      {!page ? null : (
        <>
          <dl aria-label="Notification counts by status">
            {statuses.map((status) => (
              <div key={status}>
                <dt>{status}</dt>
                <dd>{page.counts[status] ?? 0}</dd>
              </div>
            ))}
          </dl>
          <p>
            Retrying a notification is not offered here. A failed or expired
            notification is a closed record; the responsible workflow must make
            a fresh decision if the person still needs an action.
          </p>
          {!page.items.length && <p>No notifications are recorded yet.</p>}
          {page.items.length > 0 && (
            <table>
              <caption>
                Sanitized notification lifecycle. No recipient, address, body or
                action token is available on this surface.
              </caption>
              <thead>
                <tr>
                  <th scope="col">Kind</th>
                  <th scope="col">Status</th>
                  <th scope="col">Attempts</th>
                  <th scope="col">Reason</th>
                  <th scope="col">Created</th>
                  <th scope="col">Finished</th>
                  <th scope="col">Secret retained</th>
                </tr>
              </thead>
              <tbody>
                {page.items.map((item) => (
                  <tr key={item.id}>
                    <td>{item.kind}</td>
                    <td>{item.status}</td>
                    <td>{item.attempts}</td>
                    <td>{item.reason ?? '—'}</td>
                    <td>
                      <time dateTime={item.createdAt}>
                        {instant(item.createdAt)}
                      </time>
                    </td>
                    <td>
                      {item.finishedAt ? (
                        <time dateTime={item.finishedAt}>
                          {instant(item.finishedAt)}
                        </time>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td>{item.secretRetained ? 'yes' : 'no'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {page.nextCursor && (
            <button type="button" onClick={() => void more()}>
              Load older notifications
            </button>
          )}
        </>
      )}
    </div>
  );
}
