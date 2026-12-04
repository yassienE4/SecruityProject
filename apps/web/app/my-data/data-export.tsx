'use client';

import { useState } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { useHydrated } from '../use-hydrated';

/**
 * Fetches the export and hands the browser a local file. A refusal is shown as
 * text; the most common one is a sign-in older than five minutes.
 */
export function DataExport() {
  const hydrated = useHydrated();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  async function download() {
    setBusy(true);
    setFeedback(null);
    try {
      const response = await fetch('/api/account/data-export', {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: AbortSignal.timeout(20000),
      });
      if (response.status === 403) {
        setFeedback({
          kind: 'error',
          message:
            'Export refused. Your sign-in is more than five minutes old, or your session ended. Sign out, sign in again with MFA, then retry.',
        });
        return;
      }
      if (!response.ok) throw new Error('Unavailable');
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'aegis-personal-data.json';
      link.click();
      URL.revokeObjectURL(url);
      setFeedback({
        kind: 'success',
        message: 'Your personal data export was downloaded.',
      });
    } catch {
      setFeedback({
        kind: 'error',
        message: 'Export unavailable. Try again later.',
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div aria-busy={busy}>
      <button
        type="button"
        disabled={!hydrated || busy}
        onClick={() => void download()}
      >
        {busy ? 'Preparing…' : 'Download my personal data (JSON)'}
      </button>
      <AccountFeedback feedback={feedback} />
    </div>
  );
}
