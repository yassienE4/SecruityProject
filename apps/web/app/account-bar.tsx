'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { accountRequest, hasStatus } from './account-request';

/**
 * Sign-out on every page while the session is authenticated (ASVS v5.0.0-7.4.4).
 *
 * The backend decides: the bar asks `/api/auth/session` and renders nothing for
 * an anonymous, pending or unreachable session. Signing out replaces the page
 * with `/sign-in`, so private content is not left on screen afterwards. `/mfa`
 * keeps its own sign-out, which also discards displayed recovery codes.
 */
export function AccountBar() {
  const pathname = usePathname();
  const [authenticated, setAuthenticated] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true;
    fetch('/api/auth/session', {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: AbortSignal.timeout(15000),
    })
      .then((response) => (response.ok ? response.json() : null))
      .then((body: unknown) => {
        if (current) setAuthenticated(hasStatus(body, 'authenticated'));
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, []);

  if (!authenticated || pathname === '/mfa') return null;

  async function signOut() {
    setBusy(true);
    setFailed(false);
    try {
      const result = await accountRequest('/api/auth/logout', {});
      if (!hasStatus(result, 'signed-out')) throw new Error('Rejected');
      window.location.replace('/sign-in');
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <nav aria-label="Account" className="account-bar">
      <button type="button" disabled={busy} onClick={() => void signOut()}>
        Sign out
      </button>
      {failed && (
        <p role="alert">
          Sign-out was not confirmed. Try again, or close the browser.
        </p>
      )}
    </nav>
  );
}
