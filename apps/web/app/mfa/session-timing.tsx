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
      <h3 id="session-timing-title">Session timing and freshness</h3>
      <p>
        These are the server’s last reported deadlines, in your local time.
        Background checks do not count as activity or extend your session. Only
        the server decides expiry and sensitive-action freshness.
      </p>
      {!policy && !unavailable && <p>Checking session timing…</p>}
      {unavailable && (
        <p role="alert">
          Session timing is unavailable. Any displayed deadlines may be out of
          date; access and freshness cannot be confirmed. Retrying
          automatically.
        </p>
      )}
      {policy && (
        <dl>
          <dt>Idle expiry</dt>
          <dd>
            <SessionTime timestamp={policy.idleExpiresAt} />
          </dd>
          <dt>Absolute expiry</dt>
          <dd>
            <SessionTime timestamp={policy.absoluteExpiresAt} />
          </dd>
          <dt>Sensitive-action freshness deadline</dt>
          <dd>
            <SessionTime timestamp={policy.freshUntil} />
          </dd>
        </dl>
      )}
      <div aria-live="polite">
        {stale ? (
          <p>
            Sensitive-action freshness has expired. Sign out and complete a full
            password and MFA sign-in again. This check cannot reauthenticate
            you.
          </p>
        ) : policy ? (
          <p>
            Freshness was current at the last server check, not a guarantee of
            access.
          </p>
        ) : null}
        {freshness === 'fresh' && (
          <p>
            The server accepted this freshness check. No business privilege was
            granted.
          </p>
        )}
        {freshness === 'error' && (
          <p>
            Freshness could not be verified. Try again or sign in with your
            password and MFA.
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
          <a href="/sign-in">Sign in again with password and MFA</a>
        </p>
      )}
    </section>
  );
}
