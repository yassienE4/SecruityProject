'use client';

import { useState } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest, AccountRequestError } from '../account-request';
import { useHydrated } from '../use-hydrated';

type Verified = {
  valid: true;
  issueId: string;
  issuedAt: string;
  keyVersion: number;
  algorithm: string;
  signature: string;
  statement: string;
  resultCount: number;
};

function isVerified(value: unknown): value is Verified {
  return (
    typeof value === 'object' &&
    value !== null &&
    'valid' in value &&
    value.valid === true &&
    'issueId' in value &&
    typeof value.issueId === 'string'
  );
}

/**
 * Hashes the chosen file locally with Web Crypto and asks the server whether
 * that exact digest was issued and signed. The file itself is never uploaded.
 */
export function VerifyTranscript() {
  const hydrated = useHydrated();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [result, setResult] = useState<Verified | null>(null);

  async function check(file: File) {
    setBusy(true);
    setFeedback(null);
    setResult(null);
    try {
      if (file.size > 5 * 1024 * 1024) {
        setFeedback({
          kind: 'error',
          message:
            'Not verified. That file is too large to be an Aegis transcript.',
        });
        return;
      }
      const digest = Array.from(
        new Uint8Array(
          await crypto.subtle.digest('SHA-256', await file.arrayBuffer()),
        ),
      )
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
      const response = await accountRequest('/api/transcripts/verify', {
        digest,
      });
      if (isVerified(response)) {
        setResult(response);
        setFeedback({
          kind: 'success',
          message:
            'Verified. This file is exactly the transcript Aegis issued and signed.',
        });
      } else
        setFeedback({
          kind: 'error',
          message:
            'Not verified. Aegis did not issue this exact file, or it was changed after issue.',
        });
    } catch (error) {
      setFeedback({
        kind: 'error',
        message:
          error instanceof AccountRequestError && error.status === 429
            ? 'Too many checks from your network. Wait a minute, then try again.'
            : 'Verification unavailable. Try again later.',
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div aria-busy={busy}>
      <label>
        Transcript PDF
        <input
          type="file"
          accept="application/pdf,.pdf"
          disabled={!hydrated || busy}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) void check(file);
          }}
        />
      </label>
      <AccountFeedback feedback={feedback} />
      {result ? (
        <dl>
          <dt>Verification ID</dt>
          <dd>{result.issueId}</dd>
          <dt>Issued</dt>
          <dd>{new Date(result.issuedAt).toISOString()}</dd>
          <dt>Results listed</dt>
          <dd>{result.resultCount}</dd>
          <dt>Signature</dt>
          <dd>
            {result.algorithm}, key version {result.keyVersion}
          </dd>
          <dt>Signed statement</dt>
          <dd>
            <code>{result.statement}</code>
          </dd>
          <dt>Signature value (base64)</dt>
          <dd>
            <code>{result.signature}</code>
          </dd>
        </dl>
      ) : null}
    </div>
  );
}
