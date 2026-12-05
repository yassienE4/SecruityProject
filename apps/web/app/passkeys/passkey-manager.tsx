'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest, AccountRequestError } from '../account-request';
import { useHydrated } from '../use-hydrated';
import { passkeysSupported, registerPasskey } from './passkey-client';

type Passkey = {
  id: string;
  name: string;
  deviceType: string;
  backedUp: boolean;
  createdAt: string;
  lastUsedAt: string | null;
};

const stale =
  'Refused. You signed in more than 5 minutes ago, or your session ended. Sign out, sign in again, then try again.';

export function PasskeyManager() {
  const hydrated = useHydrated();
  const [items, setItems] = useState<Passkey[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/account/passkeys', {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error('Unavailable');
      const body = (await response.json()) as { items: Passkey[] };
      setItems(body.items);
    } catch {
      setItems(null);
      setFeedback({
        kind: 'error',
        message: 'Passkeys unavailable. Sign in first.',
      });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = String(new FormData(form).get('name') ?? '').trim();
    setBusy(true);
    setFeedback(null);
    try {
      await registerPasskey(name);
      form.reset();
      setFeedback({ kind: 'success', message: `Passkey “${name}” added.` });
    } catch (error) {
      setFeedback({
        kind: 'error',
        message:
          error instanceof AccountRequestError && error.status === 403
            ? stale
            : 'Passkey not added. You cancelled the browser prompt, the key is already added, or the name has characters that are not allowed.',
      });
    } finally {
      setBusy(false);
      await load();
    }
  }

  async function revoke(passkey: Passkey) {
    setBusy(true);
    setFeedback(null);
    try {
      await accountRequest(`/api/account/passkeys/${passkey.id}/revoke`, {});
      setFeedback({
        kind: 'success',
        message: `Passkey “${passkey.name}” removed.`,
      });
    } catch {
      setFeedback({ kind: 'error', message: stale });
    } finally {
      setBusy(false);
      await load();
    }
  }

  return (
    <div aria-busy={busy}>
      {items && items.length > 0 ? (
        <table>
          <caption>Your passkeys</caption>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Type</th>
              <th scope="col">Added</th>
              <th scope="col">Last used</th>
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((passkey) => (
              <tr key={passkey.id}>
                <td>{passkey.name}</td>
                <td>
                  {passkey.deviceType === 'multiDevice'
                    ? 'Synced passkey'
                    : 'Device-bound key'}
                </td>
                <td>{new Date(passkey.createdAt).toLocaleString()}</td>
                <td>
                  {passkey.lastUsedAt
                    ? new Date(passkey.lastUsedAt).toLocaleString()
                    : 'Never'}
                </td>
                <td>
                  <button
                    type="button"
                    disabled={!hydrated || busy}
                    onClick={() => void revoke(passkey)}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        items && <p>No passkeys yet.</p>
      )}
      {hydrated && !passkeysSupported() ? (
        <p role="alert">This browser does not support passkeys.</p>
      ) : (
        <form method="post" onSubmit={(event) => void add(event)}>
          <fieldset disabled={!hydrated || busy}>
            <legend>Add a passkey</legend>
            <label htmlFor="passkey-name">Name</label>
            <input
              id="passkey-name"
              name="name"
              required
              maxLength={60}
              placeholder="Work laptop"
              autoComplete="off"
            />
            <button type="submit">
              {busy ? 'Waiting for your device…' : 'Add passkey'}
            </button>
          </fieldset>
        </form>
      )}
      <AccountFeedback feedback={feedback} />
    </div>
  );
}
