'use client';

import { useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest, hasStatus } from '../account-request';
import { useHydrated } from '../use-hydrated';

export function SignInForm() {
  const hydrated = useHydrated();
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    const form = event.currentTarget;
    const fields = new FormData(form);
    setBusy(true);
    setFeedback(null);
    try {
      const response = await accountRequest('/api/auth/password', {
        email: String(fields.get('email') ?? ''),
        password: String(fields.get('password') ?? ''),
      });
      if (
        !hasStatus(response, 'mfa-required') ||
        !('authenticated' in response) ||
        response.authenticated !== false
      )
        throw new Error('Rejected');
      form.reset();
      window.location.assign('/mfa');
    } catch {
      form.reset();
      setFeedback({
        kind: 'error',
        message:
          'Request rejected. Check your email address and password, or ask your support officer for help.',
      });
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      <h2>Password verification</h2>
      <p id="sign-in-help">
        Use the account you activated. The password alone does not sign you in.
        Next, you confirm it is you with your authenticator app, a recovery code
        or a passkey.
      </p>
      <form
        method="post"
        onSubmit={(event) => void submit(event)}
        aria-busy={busy}
      >
        <fieldset disabled={!hydrated || busy}>
          <legend className="visually-hidden">Sign-in credentials</legend>
          <label htmlFor="email">Email address</label>
          <input
            id="email"
            name="email"
            type="email"
            autoComplete="username"
            required
          />
          <label htmlFor="password">Password</label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            aria-describedby={
              feedback ? 'sign-in-help account-feedback' : 'sign-in-help'
            }
            required
          />
          <button type="submit">
            {busy ? 'Verifying…' : 'Continue to MFA'}
          </button>
        </fieldset>
      </form>
      <AccountFeedback feedback={feedback} />
    </>
  );
}
