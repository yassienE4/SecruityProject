'use client';

import { useEffect, useState } from 'react';

/**
 * Has this component hydrated in the browser?
 *
 * A form that is present in the server-rendered HTML can be submitted before
 * React attaches its `onSubmit` handler. In that window a click is a **native**
 * submit, and because these forms carry no `action`/`method` it becomes a `GET`
 * to the current URL with every field in the query string — so the password
 * typed into `/sign-in` (or the operator capability on `/invitations`) would be
 * written into browser history, the `Referer` header and any access log, and
 * the page would never show its own error feedback.
 *
 * Components that render a form in server HTML gate their controls on this so
 * the pre-hydration state is "nothing is submittable yet". Playwright (and a
 * person) then wait for the control to become enabled instead of racing
 * hydration, and with JavaScript off no submit can happen at all.
 */
export function useHydrated(): boolean {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  return hydrated;
}
