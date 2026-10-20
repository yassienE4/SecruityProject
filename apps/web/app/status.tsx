'use client';

import { useState } from 'react';

export function FoundationCheck() {
  const [state, setState] = useState<'idle' | 'checking' | 'passed' | 'failed'>(
    'idle',
  );
  async function check() {
    setState('checking');
    try {
      const options = {
        cache: 'no-store' as const,
        signal: AbortSignal.timeout(10000),
      };
      const health = await fetch('/api/health/ready', options);
      if (!health.ok) throw new Error('unavailable');
      const tokenResponse = await fetch('/api/local-probe/csrf', options);
      if (!tokenResponse.ok) throw new Error('unavailable');
      const token: unknown = await tokenResponse.json();
      if (
        typeof token !== 'object' ||
        token === null ||
        !('csrfToken' in token) ||
        typeof token.csrfToken !== 'string'
      )
        throw new Error('invalid token');
      const result = await fetch('/api/local-probe/echo', {
        ...options,
        method: 'POST',
        headers: { 'x-csrf-token': token.csrfToken },
      });
      if (!result.ok) throw new Error('rejected');
      setState('passed');
    } catch {
      setState('failed');
    }
  }
  const labels = {
    idle: 'Not checked',
    checking: 'Checking local services…',
    passed:
      'Backend, database and CSRF check passed. This is not authentication.',
    failed:
      'Check failed. Start local services and inspect sanitized server logs.',
  };
  return (
    <div className="check">
      <button
        type="button"
        disabled={state === 'checking'}
        onClick={() => void check()}
      >
        {state === 'checking' ? 'Checking…' : 'Run local check'}
        <span aria-hidden="true"> ↗</span>
      </button>
      <p role="status" aria-live="polite" data-state={state}>
        {labels[state]}
      </p>
    </div>
  );
}
