'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest, hasStatus } from '../account-request';
import { verifyWithPasskey } from '../passkeys/passkey-client';
import { SessionTiming } from './session-timing';

type SessionStatus =
  | 'anonymous'
  | 'mfa-enrollment'
  | 'mfa-challenge'
  | 'authenticated'
  | 'step-up-required'
  | 'expired';
type Enrollment = { secret: string; uri: string };
const rejected =
  'Request rejected. Check your code or sign in again. Contact your operator if you need help.';

function enrollmentDetails(value: unknown): value is Enrollment {
  return (
    typeof value === 'object' &&
    value !== null &&
    'secret' in value &&
    typeof value.secret === 'string' &&
    value.secret.length > 0 &&
    'uri' in value &&
    typeof value.uri === 'string' &&
    value.uri.startsWith('otpauth://totp/')
  );
}

export function MfaForm() {
  const submitting = useRef(false);
  const [status, setStatus] = useState<SessionStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [method, setMethod] = useState<'totp' | 'recovery'>('totp');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const endSession = useCallback((current: 'expired' | 'anonymous') => {
    setEnrollment(null);
    setRecoveryCodes([]);
    setMethod('totp');
    setStatus(current);
    setFeedback({
      kind: 'error',
      message:
        current === 'expired'
          ? 'Your session has expired. Sign in again with your password and MFA.'
          : 'Your session is no longer authenticated. Sign in again with your password and MFA.',
    });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    async function checkSession() {
      try {
        const response = await fetch('/api/auth/session', {
          cache: 'no-store',
          credentials: 'same-origin',
          signal: controller.signal,
        });
        if (!response.ok) throw new Error('Rejected');
        const result: unknown = await response.json();
        const states: SessionStatus[] = [
          'anonymous',
          'mfa-enrollment',
          'mfa-challenge',
          'authenticated',
          'step-up-required',
        ];
        const current = states.find((state) => hasStatus(result, state));
        if (!current) throw new Error('Rejected');
        if (!controller.signal.aborted) setStatus(current);
      } catch {
        if (!controller.signal.aborted)
          setFeedback({ kind: 'error', message: rejected });
      }
    }
    void checkSession();
    return () => controller.abort();
  }, []);

  async function perform(action: () => Promise<void>) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await action();
    } catch {
      setFeedback({ kind: 'error', message: rejected });
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  async function beginEnrollment() {
    await perform(async () => {
      const result = await accountRequest('/api/auth/enrollment', {});
      if (!enrollmentDetails(result)) throw new Error('Rejected');
      setEnrollment(result);
      setFeedback({
        kind: 'success',
        message:
          'Authenticator setup ready. Enter its current code to finish enrollment.',
      });
    });
  }

  async function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    await perform(async () => {
      try {
        const stepUp = status === 'step-up-required';
        const result = await accountRequest(
          stepUp ? '/api/auth/step-up' : '/api/auth/factor',
          {
            code: String(fields.get('code') ?? ''),
            method,
          },
        );
        if (!hasStatus(result, 'authenticated')) throw new Error('Rejected');
        const codes =
          'recoveryCodes' in result ? result.recoveryCodes : undefined;
        if (
          codes !== undefined &&
          (!Array.isArray(codes) ||
            !codes.every((code) => typeof code === 'string'))
        )
          throw new Error('Rejected');
        setEnrollment(null);
        setRecoveryCodes(codes ?? []);
        setStatus('authenticated');
        setFeedback({
          kind: 'success',
          message: codes?.length
            ? 'MFA verified. Save your recovery codes now: they are shown only once.'
            : stepUp
              ? 'Identity confirmed. Your session continues on this network.'
              : 'MFA verified. You are signed in.',
        });
      } finally {
        form.reset();
      }
    });
  }

  /** SRS M01-07: prove the second factor with a passkey instead of a code. */
  async function passkey() {
    const stepUp = status === 'step-up-required';
    await perform(async () => {
      await verifyWithPasskey();
      setEnrollment(null);
      setStatus('authenticated');
      setFeedback({
        kind: 'success',
        message: stepUp
          ? 'Identity confirmed with your passkey. Your session continues on this network.'
          : 'Passkey verified. You are signed in.',
      });
    });
  }

  async function logout() {
    await perform(async () => {
      const result = await accountRequest('/api/auth/logout', {});
      if (!hasStatus(result, 'signed-out')) throw new Error('Rejected');
      setEnrollment(null);
      setRecoveryCodes([]);
      setStatus('anonymous');
      setFeedback({ kind: 'success', message: 'You are signed out.' });
    });
  }

  const pending =
    status === 'mfa-enrollment' ||
    status === 'mfa-challenge' ||
    status === 'step-up-required';

  return (
    <>
      <h2>
        {status === 'mfa-enrollment'
          ? 'Set up your authenticator'
          : 'Second-factor verification'}
      </h2>
      {status === null && !feedback && (
        <p role="status">Checking your session…</p>
      )}
      {status === 'anonymous' && (
        <p>Sign in with your password before verifying MFA.</p>
      )}
      {(status === 'anonymous' ||
        status === 'expired' ||
        (status === null && feedback)) && <a href="/sign-in">Go to sign in</a>}
      {status === 'step-up-required' && (
        <p role="alert">
          Your network changed during this session. Confirm it is you with your
          authenticator before you continue. If this was not you, sign out.
        </p>
      )}
      {pending && (
        <p id="mfa-help">
          Learning access is unavailable until MFA is verified. Authenticator
          codes have six digits; use the current code and keep your device clock
          synchronized.
        </p>
      )}
      {status === 'mfa-enrollment' && !enrollment && (
        <>
          <p>
            Only start setup on a private screen. The secret stays on this page
            in memory; do not share it. If you reload, choose setup again to
            continue.
          </p>
          <button disabled={busy} onClick={() => void beginEnrollment()}>
            {busy ? 'Preparing…' : 'Set up authenticator'}
          </button>
        </>
      )}
      {enrollment && (
        <section aria-label="Authenticator setup">
          <p>
            Enter this secret manually in your authenticator, or open the setup
            link on your authenticator device. Neither is a learning-access
            link.
          </p>
          <p>
            Manual setup secret:{' '}
            <code className="mfa-secret" aria-label="Manual setup secret">
              {enrollment.secret}
            </code>
          </p>
          <a href={enrollment.uri} rel="noreferrer">
            Open in authenticator
          </a>
        </section>
      )}
      {pending &&
        (status === 'mfa-challenge' ||
          status === 'step-up-required' ||
          enrollment) && (
          <>
            {(status === 'mfa-challenge' || status === 'step-up-required') && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void passkey()}
              >
                Use a passkey or security key
              </button>
            )}
            {(status === 'mfa-challenge' || status === 'step-up-required') && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setMethod(method === 'totp' ? 'recovery' : 'totp');
                  setFeedback(null);
                }}
              >
                {method === 'totp'
                  ? 'Use a recovery code'
                  : 'Use authenticator instead'}
              </button>
            )}
            {/*
            `pending` is only true after the session probe resolves in an
            effect, so this form never exists in the server-rendered HTML and a
            pre-hydration submit cannot happen today. `method="post"` is still
            required by the credential-form convention: it costs nothing, and it
            keeps the invariant true if this markup is ever moved into the
            initial render, where a native submit would become a GET and put the
            one-time code in the URL, history and Referer.
          */}
            <form
              key={method}
              method="post"
              onSubmit={(event) => void verify(event)}
              aria-busy={busy}
            >
              <fieldset disabled={busy}>
                <legend className="visually-hidden">
                  Verify second factor
                </legend>
                <label htmlFor="code">
                  {method === 'totp' ? 'Authenticator code' : 'Recovery code'}
                </label>
                <input
                  id="code"
                  name="code"
                  type={method === 'totp' ? 'text' : 'password'}
                  inputMode={method === 'totp' ? 'numeric' : 'text'}
                  autoComplete="one-time-code"
                  pattern={method === 'totp' ? '[0-9]{6}' : undefined}
                  maxLength={method === 'totp' ? 6 : 128}
                  spellCheck={false}
                  autoCapitalize="none"
                  aria-describedby={
                    feedback?.kind === 'error'
                      ? 'mfa-help account-feedback'
                      : 'mfa-help'
                  }
                  required
                />
                <button type="submit">
                  {busy ? 'Verifying…' : 'Verify MFA'}
                </button>
              </fieldset>
            </form>
          </>
        )}
      {status === 'authenticated' && recoveryCodes.length > 0 && (
        <section aria-labelledby="recovery-title">
          <h3 id="recovery-title">Save your recovery codes</h3>
          <p>
            Store these in a secure password manager. Each code works once after
            password verification. Leaving or reloading this page loses this
            display; the codes cannot be shown again.
          </p>
          <ul aria-label="Recovery codes">
            {recoveryCodes.map((code) => (
              <li key={code}>
                <code>{code}</code>
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={() => {
              setRecoveryCodes([]);
              setFeedback({
                kind: 'success',
                message: 'Recovery codes dismissed. You are signed in.',
              });
            }}
          >
            I saved my recovery codes
          </button>
        </section>
      )}
      {status === 'authenticated' && recoveryCodes.length === 0 && (
        <p>MFA is complete. Your session is authenticated.</p>
      )}
      {status === 'authenticated' && (
        <SessionTiming onSessionEnd={endSession} />
      )}
      {(pending || status === 'authenticated') && (
        <button type="button" disabled={busy} onClick={() => void logout()}>
          Sign out
          {recoveryCodes.length > 0 ? ' and discard displayed codes' : ''}
        </button>
      )}
      <AccountFeedback feedback={feedback} />
    </>
  );
}
