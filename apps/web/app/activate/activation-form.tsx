'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest, hasStatus } from '../account-request';

const rejected =
  'Request rejected. Check your password, or ask your support officer for help.';

export function ActivationForm() {
  const token = useRef('');
  const initialized = useRef(false);
  const submitting = useRef(false);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [complete, setComplete] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
    const fragment = window.location.hash;
    window.history.replaceState(
      window.history.state,
      '',
      window.location.pathname + window.location.search,
    );
    token.current = new URLSearchParams(fragment.slice(1)).get('token') ?? '';
    setReady(Boolean(token.current));
    if (!token.current) setFeedback({ kind: 'error', message: rejected });
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || !token.current || complete) return;
    submitting.current = true;
    const form = event.currentTarget;
    const fields = new FormData(form);
    setBusy(true);
    setFeedback(null);
    try {
      const response = await accountRequest('/api/activation', {
        token: token.current,
        password: String(fields.get('password') ?? ''),
      });
      if (
        !hasStatus(response, 'mfa-required') ||
        !('authenticated' in response) ||
        response.authenticated !== false
      )
        throw new Error('Rejected');
      token.current = '';
      setComplete(true);
      setFeedback({
        kind: 'success',
        message:
          'Password set. Next, set up your authenticator app. You are not signed in yet, and you cannot use courses until you finish.',
      });
    } catch {
      setFeedback({ kind: 'error', message: rejected });
    } finally {
      form.reset();
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      <h2>Choose your password</h2>
      <p id="password-help">
        Use a unique password from your password manager. It must be 15 to 128
        characters long. You can use spaces and paste it in. The server refuses
        passwords that contain your name or email, and passwords found in known
        breaches. Your activation link works once and then expires. Keep this
        page open until you finish, because reloading removes the link from the
        page.
      </p>
      {!complete && (
        <form
          method="post"
          onSubmit={(event) => void submit(event)}
          aria-busy={busy}
        >
          <fieldset disabled={!ready || busy}>
            <legend className="visually-hidden">Account password</legend>
            <label htmlFor="password">New password</label>
            <input
              id="password"
              name="password"
              type="password"
              autoComplete="new-password"
              aria-describedby={
                feedback?.kind === 'error'
                  ? 'password-help account-feedback'
                  : 'password-help'
              }
              required
            />
            <button type="submit">
              {busy ? 'Submitting…' : 'Set password'}
            </button>
          </fieldset>
        </form>
      )}
      <AccountFeedback feedback={feedback} />
      {complete && <a href="/mfa">Continue to set up your authenticator</a>}
    </>
  );
}
