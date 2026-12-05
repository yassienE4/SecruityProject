'use client';

import { useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest, hasStatus } from '../account-request';
import { useHydrated } from '../use-hydrated';

export function InvitationForm() {
  const hydrated = useHydrated();
  const [operatorReady, setOperatorReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const submitting = useRef(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    const form = event.currentTarget;
    const fields = new FormData(form);
    setBusy(true);
    setFeedback(null);
    try {
      if (!operatorReady) {
        const response = await accountRequest('/api/invitations/operator', {
          credential: String(fields.get('credential') ?? ''),
        });
        if (!hasStatus(response, 'operator-ready')) throw new Error('Rejected');
        form.reset();
        setOperatorReady(true);
        setFeedback({
          kind: 'success',
          message: 'Local operator ready. You can now invite a test user.',
        });
      } else {
        const response = await accountRequest('/api/invitations', {
          email: String(fields.get('email') ?? ''),
          displayName: String(fields.get('displayName') ?? ''),
        });
        if (!hasStatus(response, 'invitation-processed'))
          throw new Error('Rejected');
        form.reset();
        setFeedback({
          kind: 'success',
          message:
            'Invitation processed. If the address can receive one, an activation link arrives in the local mailbox.',
        });
      }
    } catch {
      setFeedback({
        kind: 'error',
        message:
          'Request rejected. Check the details and your operator capability, then try again.',
      });
    } finally {
      if (!operatorReady) form.reset();
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      <h2>
        {operatorReady ? 'Invite a test user' : 'Authorize local operator'}
      </h2>
      <p id="invitation-help">
        {operatorReady
          ? 'Use made-up @example.invalid details only. Invitations go to the local mailbox. An address that already has an account gets the same response, so this form does not reveal who has an account.'
          : 'Enter the local operator capability that the seed script generated. It lets you send invitations and nothing else.'}
      </p>
      <form
        method="post"
        onSubmit={(event) => void submit(event)}
        aria-busy={busy}
      >
        <fieldset
          disabled={!hydrated || busy}
          aria-describedby={
            feedback?.kind === 'error'
              ? 'invitation-help account-feedback'
              : 'invitation-help'
          }
        >
          <legend className="visually-hidden">
            {operatorReady ? 'Invitation details' : 'Operator capability'}
          </legend>
          {operatorReady ? (
            <>
              <label htmlFor="email">Synthetic email address</label>
              <input
                id="email"
                name="email"
                type="email"
                autoComplete="off"
                required
              />
              <label htmlFor="displayName">Display name</label>
              <input
                id="displayName"
                name="displayName"
                autoComplete="off"
                required
              />
            </>
          ) : (
            <>
              <label htmlFor="credential">Local operator capability</label>
              <input
                id="credential"
                name="credential"
                type="password"
                autoComplete="off"
                required
              />
            </>
          )}
          <button type="submit">
            {busy
              ? 'Submitting…'
              : operatorReady
                ? 'Send invitation'
                : 'Authorize operator'}
          </button>
        </fieldset>
      </form>
      <AccountFeedback feedback={feedback} />
    </>
  );
}
