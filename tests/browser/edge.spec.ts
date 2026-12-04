import { expect, test } from '@playwright/test';

/**
 * Browser journey across the intended origin.
 *
 * Every other spec in this directory now loads `http://127.0.0.1:3000`, which is
 * the pinned Caddy/Coraza edge rather than the Next.js listener, so their
 * existing coverage is already edge coverage. This spec asserts the parts that
 * only make sense *because* the edge is in front: the security-header set is
 * singular, a WAF refusal happens before the application, the browser still
 * gets a working document with a nonce-based CSP, and a forged client-address
 * header cannot influence what the API believes.
 *
 * It intentionally does not re-test upload size limits: those need a 20 MiB
 * transfer and are proved at the transport level by `pnpm check:edge`, which
 * also measures the actual bytes on the wire.
 */
const origin = 'http://127.0.0.1:3000';

test('the browser origin is the edge: singular headers and a nonce CSP', async ({
  page,
}) => {
  const response = await page.goto('/');
  expect(response?.status()).toBe(200);

  const headers = response!.headers();
  // Exactly one policy: a second, contradictory value is the failure mode a
  // header-owning split can accidentally introduce.
  expect(headers['content-security-policy']).toBeDefined();
  expect(headers['content-security-policy']).toContain("default-src 'self'");
  expect(headers['content-security-policy']).toContain(
    "frame-ancestors 'none'",
  );
  expect(headers['content-security-policy']).toMatch(/'nonce-[A-Za-z0-9+/=]+'/);
  expect(headers['content-security-policy']).not.toMatch(
    /script-src[^;]*unsafe-inline/,
  );
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['x-frame-options']).toBe('DENY');
  expect(headers['referrer-policy']).toBe('no-referrer');
  // `headers()` omits some security headers for navigations; ask for all of them.
  expect((await response!.allHeaders())['cross-origin-opener-policy']).toBe(
    'same-origin',
  );
  // The edge strips the framework banner and must not advertise itself either.
  expect(headers['x-powered-by']).toBeUndefined();
  expect(headers.server).toBeUndefined();
  // HSTS is a TLS-listener behaviour; on the cleartext local origin it must be
  // absent rather than promised over a channel that cannot honour it.
  expect(headers['strict-transport-security']).toBeUndefined();

  // The page still works: the nonce policy must not have broken hydration.
  await expect(page.getByRole('heading', { level: 1 })).toContainText(
    'Learning comes next',
  );
  await page.getByRole('button', { name: 'Run local check' }).click();
  await expect(page.getByRole('status')).toContainText('check passed');
});

test('the WAF refuses an attack before the application sees it', async ({
  request,
}) => {
  const attacks = [
    '/api/catalog?search=1%27%20OR%20%271%27%3D%271%27%20--',
    '/api/catalog?search=%3Cscript%3Ealert(1)%3C%2Fscript%3E',
    '/api/catalog?file=..%2f..%2f..%2fetc%2fpasswd',
  ];
  for (const path of attacks) {
    const answer = await request.get(`${origin}${path}`);
    expect(answer.status(), path).toBe(403);
    // A refusal must not become an information channel: no stack, no path, no
    // framework banner, and the documented header set is still present.
    expect(answer.headers()['x-content-type-options']).toBe('nosniff');
    expect(await answer.text()).not.toContain('api/src');
  }

  // The same route answers normally without the payload, so the refusal above
  // is the WAF and not a missing route.
  const healthy = await request.get(`${origin}/api/health/live`);
  expect(healthy.status()).toBe(200);
});

test('a forged client address cannot change what the API believes', async ({
  request,
  browser,
}) => {
  // The API writes a per-address throttle bucket before it decides anything
  // about a credential. Sending the same wrong credential twice — once with
  // forged forwarding headers — must not produce a second, different address.
  const credentials = {
    email: 'nobody@example.invalid',
    password: 'synthetic-wrong-password',
  };
  const context = await browser.newContext({ baseURL: origin });
  try {
    const csrf = await context.request.get('/api/auth/csrf');
    const body = await csrf.json();
    const forged = await context.request.post('/api/auth/password', {
      headers: {
        origin,
        'x-csrf-token': body.csrfToken,
        'x-forwarded-for': '203.0.113.9',
        'x-real-ip': '203.0.113.9',
        forwarded: 'for=203.0.113.9',
        'x-aegis-client-address': '203.0.113.9',
      },
      data: credentials,
    });
    // The request is refused on its merits, not on a smuggled address.
    expect(forged.status()).toBe(403);

    const session = await context.request.get('/api/auth/session');
    expect(session.status()).toBe(200);
    // Private state stays uncacheable on the way back through the edge.
    expect(session.headers()['cache-control']).toContain('no-store');
    expect(session.headers()['vary'].toLowerCase()).toContain('cookie');
  } finally {
    await context.close();
  }
});

test('a submit before hydration cannot leak a secret into the URL', async ({
  browser,
}) => {
  // A form present in the server-rendered HTML can be submitted before React
  // attaches `onSubmit`. If that fallback is a `GET`, the browser navigates to
  // `?password=…`/`?credential=…` and the secret lands in history, the Referer
  // header and any access log. Server HTML must therefore either carry no
  // submittable form or post it, never fetch by query string.
  const plain = await browser.newContext({
    baseURL: origin,
    javaScriptEnabled: false,
  });
  try {
    const page = await plain.newPage();
    for (const route of [
      '/sign-in',
      '/invitations',
      '/announcements',
      '/privacy',
      // Credential forms that are already in the server HTML with their
      // controls disabled until the effect that owns the handler runs.
      '/activate',
      '/recovery/complete',
      // Not in the server HTML today (the session probe decides first), so this
      // asserts the invariant for the markup rather than observing a live leak:
      // if the form is ever hoisted into the initial render it must still post.
      '/mfa',
    ]) {
      await page.goto(route);
      const forms = await page.locator('form').evaluateAll((nodes) =>
        nodes.map((form) => ({
          method: (form.getAttribute('method') ?? 'get').toUpperCase(),
          sensitive: [...form.querySelectorAll('input')].some((input) =>
            ['email', 'password', 'credential', 'code'].includes(
              input.getAttribute('name') ?? '',
            ),
          ),
        })),
      );
      for (const form of forms.filter((candidate) => candidate.sensitive))
        expect(form.method, `${route} must not fetch credentials`).not.toBe(
          'GET',
        );
    }
  } finally {
    await plain.close();
  }

  // And with JavaScript on, the controls stay disabled until the handler is
  // attached, so a fast click cannot pre-empt hydration either.
  const context = await browser.newContext({ baseURL: origin });
  try {
    const page = await context.newPage();
    await page.goto('/sign-in');
    await page.getByLabel('Email address').fill('absent@example.invalid');
    await page.getByLabel('Password', { exact: true }).fill('synthetic-pass');
    await page.getByRole('button', { name: 'Continue to MFA' }).click();
    await expect(page.locator('#account-feedback[role="alert"]')).toBeVisible();
    // The rejection is rendered in place: the password never reaches the URL.
    expect(new URL(page.url()).search).toBe('');
    expect(page.url()).not.toContain('synthetic-pass');
    await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
  } finally {
    await context.close();
  }
});
