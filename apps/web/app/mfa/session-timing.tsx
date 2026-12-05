'use client';

import { useEffect, useRef, useState } from 'react';
import {
  AccountRequestError,
  accountRequest,
  hasStatus,
} from '../account-request';

type Policy = {
  status: 'authenticated';
  idleExpiresAt: number;
  absoluteExpiresAt: number;
  freshUntil: number;
  fresh: boolean;
};

function isPolicy(value: unknown): value is Policy {
  return (
    hasStatus(value, 'authenticated') &&
    'idleExpiresAt' in value &&
    'absoluteExpiresAt' in value &&
    'freshUntil' in value &&
    'fresh' in value &&
    typeof value.fresh === 'boolean' &&
    [value.idleExpiresAt, value.absoluteExpiresAt, value.freshUntil].every(
      (timestamp) =>
        typeof timestamp === 'number' &&
        Number.isFinite(timestamp) &&
        !Number.isNaN(new Date(timestamp).getTime()),
    )
  );
}

function SessionTime({ timestamp }: { timestamp: number }) {
  return (
    <time dateTime={new Date(timestamp).toISOString()}>
      {new Date(timestamp).toLocaleString()}
    </time>
  );
}

export function SessionTiming({
  onSessionEnd,
}: {
  onSessionEnd: (status: 'expired' | 'anonymous') => void;
}) {
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [checking, setChecking] = useState(false);
  const [freshness, setFreshness] = useState<
    'fresh' | 'stale' | 'error' | null
  >(null);
  const checkingRef = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      try {
        const response = await fetch('/api/auth/session-policy', {
          cache: 'no-store',
          credentials: 'same-origin',
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(15000),
          ]),
        });
        if (!response.ok) throw new Error('Rejected');
        const result: unknown = await response.json();
        if (controller.signal.aborted) return;
        if (hasStatus(result, 'expired') || hasStatus(result, 'anonymous')) {
          onSessionEnd(hasStatus(result, 'expired') ? 'expired' : 'anonymous');
          return;
        }
        if (!isPolicy(result)) throw new Error('Rejected');
        setPolicy(result);
        setUnavailable(false);
      } catch {
        if (controller.signal.aborted) return;
        setUnavailable(true);
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => void poll(), 15000);
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [onSessionEnd]);

  async function checkFreshness() {
    if (checkingRef.current) return;
    checkingRef.current = true;
    setChecking(true);
    setFreshness(null);
    try {
      const result = await accountRequest('/api/auth/freshness', {});
      if (!hasStatus(result, 'fresh')) throw new Error('Rejected');
      setFreshness('fresh');
    } catch (error) {
      setFreshness(
        error instanceof AccountRequestError &&
          error.status === 403 &&
          hasStatus(error.result, 'reauthentication-required')
          ? 'stale'
          : 'error',
      );
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  }

  const stale = policy?.fresh === false || freshness === 'stale';

  return (
    <section aria-labelledby="session-timing-title">
      <h3 id="session-timing-title">Session times</h3>
      <p>
        These are the latest deadlines from the server, in your local time.
        Checking them does not count as activity and does not extend your
        session. The server decides when your session ends.
      </p>
      {!policy && !unavailable && <p>Checking session timing…</p>}
      {unavailable && (
        <p role="alert">
          Session times are unavailable, so the deadlines shown may be out of
          date. Retrying automatically.
        </p>
      )}
      {policy && (
        <dl>
          <dt>Ends if idle at</dt>
          <dd>
            <SessionTime timestamp={policy.idleExpiresAt} />
          </dd>
          <dt>Ends at the latest</dt>
          <dd>
            <SessionTime timestamp={policy.absoluteExpiresAt} />
          </dd>
          <dt>Sensitive actions allowed until</dt>
          <dd>
            <SessionTime timestamp={policy.freshUntil} />
          </dd>
        </dl>
      )}
      <div aria-live="polite">
        {stale ? (
          <p>
            Your sign-in is too old for sensitive actions. Sign out, then sign
            in again with your password and authenticator. This button cannot
            sign you in again.
          </p>
        ) : policy ? (
          <p>
            Your sign-in was recent enough at the last server check. That can
            change before your next action.
          </p>
        ) : null}
        {freshness === 'fresh' && (
          <p>
            The server confirmed your sign-in is recent. This check gives you no
            extra permission.
          </p>
        )}
        {freshness === 'error' && (
          <p>
            The server could not confirm your sign-in time. Try again, or sign
            in again.
          </p>
        )}
      </div>
      <button
        type="button"
        disabled={checking}
        onClick={() => void checkFreshness()}
      >
        {checking ? 'Checking freshness…' : 'Check sensitive-action freshness'}
      </button>
      {stale && (
        <p>
          <a href="/sign-in">Sign in again</a>
        </p>
      )}
    </section>
  );
}
