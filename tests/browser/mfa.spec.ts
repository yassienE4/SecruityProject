import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

const apiRequire = createRequire(resolve('apps/api/package.json'));
const { Pool } = apiRequire('pg');
const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';

function authenticatorCode(secret: string, offset = 0) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret.toUpperCase()]
    .map((character) => {
      const index = alphabet.indexOf(character);
      if (index < 0) throw new Error('Invalid authenticator secret');
      return index.toString(2).padStart(5, '0');
    })
    .join('');
  const bytes = Buffer.from(
    (bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)),
  );
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset));
  const digest = createHmac('sha1', bytes).update(counter).digest();
  const position = digest[digest.length - 1]! & 15;
  return String(
    (digest.readUInt32BE(position) & 0x7fffffff) % 1000000,
  ).padStart(6, '0');
}

async function seedInvitation() {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error('Disposable synthetic database required');
  const url = new URL(process.env.MIGRATION_DATABASE_URL ?? 'http://invalid');
  if (
    url.hostname !== '127.0.0.1' ||
    url.port !== '55433' ||
    url.pathname !== '/aegis_local'
  )
    throw new Error('Disposable synthetic database required');
  const pool = new Pool({ connectionString: url.toString() });
  const client = await pool.connect();
  const personId = randomUUID();
  const userId = randomUUID();
  const email = `mfa-${randomUUID()}@example.invalid`;
  const token = randomBytes(32).toString('base64url');
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO person (id, display_name) VALUES ($1, $2)',
      [personId, 'Synthetic MFA learner'],
    );
    await client.query(
      'INSERT INTO user_account (id, person_id, email_canonical, status) VALUES ($1, $2, $3, $4)',
      [userId, personId, email, 'INVITED'],
    );
    await client.query(
      "INSERT INTO action_token (id, user_id, purpose, token_hash, expires_at) VALUES ($1, $2, 'INVITATION', $3, clock_timestamp() + interval '10 minutes')",
      [randomUUID(), userId, createHash('sha256').update(token).digest('hex')],
    );
    await client.query('COMMIT');
    return { userId, email, token };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

async function session(context: BrowserContext, status: string) {
  const response = await context.request.get(`${origin}/api/auth/session`);
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual({ status });
}

async function learning(context: BrowserContext, allowed: boolean) {
  const response = await context.request.get(`${origin}/api/learning`);
  expect(response.status()).toBe(allowed ? 200 : 403);
  if (allowed) expect(await response.json()).toEqual({ status: 'available' });
}

async function signIn(page: Page, email: string) {
  await page.context().request.get('/api/auth/csrf');
  const before = (await page.context().cookies()).find(
    (cookie) => cookie.name === 'aegis.local-session',
  );
  await page.goto('/sign-in');
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Continue to MFA' }).click();
  await expect(page).toHaveURL(`${origin}/mfa`);
  await expect(page.getByLabel('Authenticator code')).toBeVisible();
  const after = (await page.context().cookies()).find(
    (cookie) => cookie.name === 'aegis.local-session',
  );
  expect(
    Boolean(before && after && before.value !== after.value),
    'Password success rotates the browser session identifier',
  ).toBe(true);
}

async function signOut(page: Page) {
  await page.getByRole('button', { name: /^Sign out/ }).click();
  await expect(page.getByRole('status')).toHaveText('You are signed out.');
}

test('scoped SSR and download requests isolate actors and lose access immediately after revocation', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(90000);
  const other = await browser.newContext({ baseURL: origin });
  const pool = new Pool({
    connectionString: process.env.MIGRATION_DATABASE_URL,
  });
  async function enrolled(actor: BrowserContext) {
    const invited = await seedInvitation();
    async function post(path: string, data: object) {
      const csrf = await actor.request.get('/api/auth/csrf');
      return actor.request.post(path, {
        headers: { origin, 'x-csrf-token': (await csrf.json()).csrfToken },
        data,
      });
    }
    expect(
      (
        await post('/api/activation', { token: invited.token, password })
      ).status(),
    ).toBe(201);
    const enrollment = await post('/api/auth/enrollment', {});
    expect(enrollment.status()).toBe(201);
    const secret = (await enrollment.json()).secret;
    expect(
      (
        await post('/api/auth/factor', {
          code: authenticatorCode(secret, -1),
          method: 'totp',
        })
      ).status(),
    ).toBe(201);
    return invited;
  }
  try {
    const first = await enrolled(context);
    const second = await enrolled(other);
    const otherPage = await other.newPage();
    const organization = randomUUID(),
      offering = randomUUID();
    await pool.query(
      'INSERT INTO permission_organization(id,label) VALUES ($1,$2)',
      [organization, 'Synthetic browser organization'],
    );
    await pool.query(
      'INSERT INTO permission_offering(id,org_unit_id) VALUES ($1,$2)',
      [offering, organization],
    );
    await pool.query(
      "INSERT INTO role(id,code) VALUES ($1,'student') ON CONFLICT(code) DO NOTHING",
      [randomUUID()],
    );
    const records: {
      id: string;
      grant: string;
      relationship: string;
      label: string;
    }[] = [];
    for (const [index, invited] of [first, second].entries()) {
      const person = (
        await pool.query('SELECT person_id FROM user_account WHERE id=$1', [
          invited.userId,
        ])
      ).rows[0].person_id;
      const id = randomUUID(),
        assignment = randomUUID(),
        permission = randomUUID(),
        relationship = randomUUID();
      const label = `Synthetic private browser resource ${index}-${randomUUID()}`;
      await pool.query(
        "INSERT INTO role_assignment(id,user_id,role_id,scope_type,offering_id,valid_from) VALUES ($1,$2,(SELECT id FROM role WHERE code='student'),'OFFERING',$3,now())",
        [assignment, invited.userId, offering],
      );
      await pool.query(
        "INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,'grade.read','grade')",
        [permission, assignment],
      );
      await pool.query(
        "INSERT INTO permission_relationship(id,person_id,offering_id,kind) VALUES ($1,$2,$3,'ENROLLMENT')",
        [relationship, person, offering],
      );
      await pool.query(
        "INSERT INTO permission_resource(id,offering_id,owner_person_id,kind,label,published,clean) VALUES ($1,$2,$3,'grade',$4,true,true)",
        [id, offering, person, label],
      );
      records.push({ id, grant: permission, relationship, label });
    }
    const [own, foreign] = records;
    await page.goto('/permissions');
    await otherPage.goto('/permissions');
    await expect(page.getByText(own!.label, { exact: false })).toBeVisible();
    await expect(page.getByText(foreign!.label, { exact: false })).toHaveCount(
      0,
    );
    await expect(
      otherPage.getByText(foreign!.label, { exact: false }),
    ).toBeVisible();
    await expect(otherPage.getByText(own!.label, { exact: false })).toHaveCount(
      0,
    );
    expect(
      (
        await context.request.get(
          `/api/permission-probe/resources/${foreign!.id}/download`,
        )
      ).status(),
    ).toBe(403);
    const filtered = await context.request.get(
      `/api/permission-probe/resources?kind=grade&offeringId=${randomUUID()}&limit=1`,
    );
    expect(await filtered.json()).toEqual({ items: [], total: 0 });
    const download = await context.request.get(
      `/api/permission-probe/resources/${own!.id}/download`,
    );
    expect(download.status()).toBe(200);
    expect(await download.text()).toBe(own!.label);
    expect(download.headers()['cache-control']).toContain('no-store');
    await pool.query(
      'UPDATE permission_grant SET revoked_at=now() WHERE id=$1',
      [own!.grant],
    );
    await page.reload();
    await expect(page.getByText('No authorized resources.')).toBeVisible();
    expect(
      (
        await context.request.get(
          `/api/permission-probe/resources/${own!.id}/download`,
          { headers: { 'If-None-Match': 'old', Range: 'bytes=0-1' } },
        )
      ).status(),
    ).toBe(403);
    await pool.query(
      'UPDATE permission_relationship SET revoked_at=now() WHERE id=$1',
      [foreign!.relationship],
    );
    await otherPage.reload();
    await expect(otherPage.getByText('No authorized resources.')).toBeVisible();
    expect(
      (
        await other.request.get(
          `/api/permission-probe/resources/${foreign!.id}`,
        )
      ).status(),
    ).toBe(403);
  } finally {
    await other.close();
    await pool.end();
  }
});

test('synthetic activation enrolls MFA, restricts pending sessions, and signs in with TOTP and single-use recovery', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(90000);
  const invited = await seedInvitation();
  const messages: string[] = [];
  const requestedUrls: string[] = [];
  let enrollmentRequests = 0;
  page.on('console', (message) => messages.push(message.text()));
  page.on('request', (request) => {
    requestedUrls.push(request.url());
    if (
      request.method() === 'POST' &&
      request.url().endsWith('/api/auth/enrollment')
    )
      enrollmentRequests++;
  });
  const other = await browser.newContext({ baseURL: origin });
  try {
    await learning(other, false);
    await page.goto(`/activate#token=${invited.token}`);
    await expect(page.getByLabel('New password')).toBeEnabled();
    await page.getByLabel('New password').fill(password);
    await page.getByRole('button', { name: 'Set password' }).click();
    await page
      .getByRole('link', { name: 'Continue to set up your authenticator' })
      .click();
    await expect(
      page.getByRole('button', { name: 'Set up authenticator' }),
    ).toBeVisible();
    await session(context, 'mfa-enrollment');
    await learning(context, false);
    expect(
      enrollmentRequests,
      'No secret-bearing request occurs on mount',
    ).toBe(0);
    await page.reload();
    await expect(
      page.getByRole('button', { name: 'Set up authenticator' }),
    ).toBeVisible();
    expect(enrollmentRequests).toBe(0);
    await page.getByRole('button', { name: 'Set up authenticator' }).click();
    await expect(page.getByLabel('Manual setup secret')).toBeVisible();
    expect(enrollmentRequests).toBe(1);
    const secret = (
      await page.getByLabel('Manual setup secret').textContent()
    )?.trim();
    if (!secret) throw new Error('Authenticator setup missing');
    const setup = await page
      .getByRole('link', { name: 'Open in authenticator' })
      .getAttribute('href');
    expect(
      Boolean(
        setup &&
        new URL(setup).protocol === 'otpauth:' &&
        new URL(setup).searchParams.get('secret') === secret,
      ),
      'Manual and authenticator-link secrets match',
    ).toBe(true);
    await page.getByLabel('Authenticator code').fill('123');
    await page.getByRole('button', { name: 'Verify MFA' }).click();
    await expect(page.getByLabel('Authenticator code')).toBeFocused();
    await session(context, 'mfa-enrollment');
    const invalidCode = ['000000', '111111', '222222', '333333'].find(
      (candidate) =>
        ![-1, 0, 1].some(
          (offset) => authenticatorCode(secret, offset) === candidate,
        ),
    )!;
    await page.getByLabel('Authenticator code').fill(invalidCode);
    await page.getByRole('button', { name: 'Verify MFA' }).click();
    await expect(page.locator('#account-feedback[role="alert"]')).toBeFocused();
    await expect(page.getByLabel('Authenticator code')).toHaveValue('');
    await learning(context, false);
    await page
      .getByLabel('Authenticator code')
      .fill(authenticatorCode(secret, -1));
    await page.getByRole('button', { name: 'Verify MFA' }).click();
    await expect(
      page.getByRole('heading', { name: 'Save your recovery codes' }),
    ).toBeVisible();
    await expect(page.getByRole('status')).toBeFocused();
    await session(context, 'authenticated');
    await learning(context, true);
    await learning(other, false);
    await expect(page.getByLabel('Manual setup secret')).toHaveCount(0);
    const codes = await page
      .getByRole('list', { name: 'Recovery codes' })
      .locator('code')
      .allTextContents();
    expect(
      codes.length > 0 && new Set(codes).size === codes.length,
      'Recovery codes are unique and present',
    ).toBe(true);
    const sensitive = [secret, ...codes];
    const persisted = await page.evaluate(() =>
      JSON.stringify([
        Object.entries(localStorage),
        Object.entries(sessionStorage),
        document.cookie,
      ]),
    );
    expect(
      sensitive.some((value) => persisted.includes(value)),
      'No factor material in browser persistence',
    ).toBe(false);
    expect(
      sensitive.some((value) =>
        requestedUrls.some((url) => url.includes(value)),
      ),
      'No factor material in request URLs',
    ).toBe(false);
    await page
      .getByRole('button', { name: 'I saved my recovery codes' })
      .click();
    await expect(
      page.getByRole('list', { name: 'Recovery codes' }),
    ).toHaveCount(0);
    await page.reload();
    await expect(
      page.getByText('You are signed in and can use Aegis.'),
    ).toBeVisible();
    await expect(
      page.getByRole('list', { name: 'Recovery codes' }),
    ).toHaveCount(0);
    await signOut(page);
    await learning(context, false);

    await signIn(page, invited.email);
    await session(context, 'mfa-challenge');
    await learning(context, false);
    await page.getByLabel('Authenticator code').fill(authenticatorCode(secret));
    await page.getByRole('button', { name: 'Verify MFA' }).click();
    await expect(page.getByRole('status')).toHaveText(
      'Code accepted. You are signed in.',
    );
    await learning(context, true);
    await expect(
      page.getByRole('list', { name: 'Recovery codes' }),
    ).toHaveCount(0);
    await signOut(page);

    await signIn(page, invited.email);
    await page.getByRole('button', { name: 'Use a recovery code' }).click();
    await page.getByLabel('Recovery code', { exact: true }).fill(codes[0]!);
    await page.getByRole('button', { name: 'Verify MFA' }).click();
    await expect(page.getByRole('status')).toHaveText(
      'Code accepted. You are signed in.',
    );
    await learning(context, true);
    await expect(
      page.getByRole('list', { name: 'Recovery codes' }),
    ).toHaveCount(0);
    await signOut(page);

    await signIn(page, invited.email);
    await page.getByRole('button', { name: 'Use a recovery code' }).click();
    await page.getByLabel('Recovery code', { exact: true }).fill(codes[0]!);
    await page.getByRole('button', { name: 'Verify MFA' }).click();
    await expect(page.locator('#account-feedback[role="alert"]')).toBeFocused();
    await expect(page.getByLabel('Recovery code', { exact: true })).toHaveValue(
      '',
    );
    await session(context, 'mfa-challenge');
    await learning(context, false);
    expect(
      sensitive.some((value) =>
        messages.some((message) => message.includes(value)),
      ),
      'No factor material in browser console',
    ).toBe(false);
  } finally {
    await other.close();
  }
});

test('anonymous MFA and incorrect passwords never offer enrollment or learning access', async ({
  page,
  context,
}) => {
  await page.goto('/mfa');
  await expect(page.getByRole('link', { name: 'Go to sign in' })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Set up authenticator' }),
  ).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Verify MFA' })).toHaveCount(0);
  await learning(context, false);
  await page.getByRole('link', { name: 'Go to sign in' }).click();
  await expect(page.getByLabel('Password', { exact: true })).toHaveAttribute(
    'autocomplete',
    'current-password',
  );
  await page
    .getByLabel('Email address')
    .fill(`absent-${randomUUID()}@example.invalid`);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Continue to MFA' }).click();
  await expect(page.locator('#account-feedback[role="alert"]')).toBeFocused();
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
  await session(context, 'anonymous');
  await learning(context, false);
});

test('isolated authenticated browsers enforce session timing, CSRF, cache isolation and logout through Next', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(90000);
  const other = await browser.newContext({ baseURL: origin });
  const pool = new Pool({
    connectionString: process.env.MIGRATION_DATABASE_URL,
  });
  async function enroll(target: Page) {
    const invited = await seedInvitation();
    const actor = target.context();
    const bootstrap = await actor.request.get('/api/auth/csrf');
    const csrf = (await bootstrap.json()).csrfToken;
    const anonymous = (await actor.cookies()).find(
      (cookie) => cookie.name === 'aegis.local-session',
    );
    await target.goto(`/activate#token=${invited.token}`);
    await target.getByLabel('New password').fill(password);
    await target.getByRole('button', { name: 'Set password' }).click();
    await target
      .getByRole('link', { name: 'Continue to set up your authenticator' })
      .click();
    const pending = (await actor.cookies()).find(
      (cookie) => cookie.name === 'aegis.local-session',
    );
    expect(
      Boolean(anonymous && pending && anonymous.value !== pending.value),
      'Activation rotates the anonymous cookie',
    ).toBe(true);
    await target.getByRole('button', { name: 'Set up authenticator' }).click();
    const secret = (await target
      .getByLabel('Manual setup secret')
      .textContent())!.trim();
    await target
      .getByLabel('Authenticator code')
      .fill(authenticatorCode(secret, -1));
    await target.getByRole('button', { name: 'Verify MFA' }).click();
    await expect(
      target.getByRole('heading', { name: 'Save your recovery codes' }),
    ).toBeVisible();
    await expect(target.locator('#session-timing-title')).toBeVisible();
    const authenticated = (await actor.cookies()).find(
      (cookie) => cookie.name === 'aegis.local-session',
    );
    expect(
      Boolean(
        pending && authenticated && pending.value !== authenticated.value,
      ),
      'MFA rotates the pending cookie',
    ).toBe(true);
    for (const previous of [anonymous, pending]) {
      if (!previous) throw new Error('Expected prior session');
      const replay = await actor.request.get('/api/learning', {
        headers: { cookie: `${previous.name}=${previous.value}` },
      });
      expect(replay.status()).toBe(403);
    }
    expect(
      (
        await actor.request.post('/api/auth/freshness', {
          headers: { origin, 'x-csrf-token': csrf },
          data: {},
        })
      ).status(),
    ).toBe(403);
    return invited;
  }
  try {
    const first = await enroll(page);
    const otherPage = await other.newPage();
    await enroll(otherPage);
    const firstToken = (
      await (await context.request.get('/api/auth/csrf')).json()
    ).csrfToken;
    const secondToken = (
      await (await other.request.get('/api/auth/csrf')).json()
    ).csrfToken;
    expect(
      firstToken !== secondToken,
      'Independent session-bound synchronizer tokens',
    ).toBe(true);
    for (const path of [
      '/api/auth/freshness',
      '/api/auth/password',
      '/api/activation',
    ]) {
      const crossed = await other.request.post(path, {
        headers: { origin, 'x-csrf-token': firstToken },
        data: {},
      });
      expect(crossed.status()).toBe(403);
      const wrongOrigin = await context.request.post(path, {
        headers: {
          origin: 'https://attacker.invalid',
          'x-csrf-token': firstToken,
        },
        data: {},
      });
      expect(wrongOrigin.status()).toBe(403);
    }
    const firstPolicyResponse = await context.request.get(
      '/api/auth/session-policy',
    );
    expect(firstPolicyResponse.headers()['cache-control']).toContain('private');
    expect(firstPolicyResponse.headers()['cache-control']).toContain(
      'no-store',
    );
    const initial = await firstPolicyResponse.json();
    const second = await (
      await other.request.get('/api/auth/session-policy')
    ).json();
    expect(initial.absoluteExpiresAt).not.toBe(second.absoluteExpiresAt);
    await pool.query(
      "UPDATE mfa_challenge SET consumed_at = clock_timestamp() - interval '6 minutes' WHERE user_id = $1 AND consumed_at IS NOT NULL",
      [first.userId],
    );
    await page
      .getByRole('button', { name: 'Check sensitive-action freshness' })
      .click();
    await expect(page.getByText(/too old for sensitive actions/)).toBeVisible();
    await expect(
      otherPage.getByText(/recent enough at the last server check/),
    ).toBeVisible();
    expect(
      (await (await other.request.get('/api/auth/session-policy')).json())
        .fresh,
    ).toBe(true);
    await learning(context, true);
    await learning(other, true);
    await pool.query(
      "UPDATE mfa_challenge SET consumed_at = clock_timestamp() - interval '31 minutes', last_activity_at = clock_timestamp() - interval '30 minutes' WHERE user_id = $1 AND consumed_at IS NOT NULL",
      [first.userId],
    );
    await expect(
      page.getByText(
        'Your session expired. Sign in again with your password and authenticator.',
      ),
    ).toBeVisible({ timeout: 25000 });
    await expect(
      page.getByRole('list', { name: 'Recovery codes' }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('link', { name: 'Go to sign in' }),
    ).toBeVisible();
    await learning(context, false);
    await learning(other, true);
    const oldCookies = await other.cookies();
    await signOut(otherPage);
    expect(
      (await other.cookies()).some(
        (cookie) => cookie.name === 'aegis.local-session',
      ),
    ).toBe(false);
    await learning(other, false);
    await other.addCookies(oldCookies);
    await learning(other, false);
    await otherPage.reload();
    await expect(
      otherPage.getByRole('link', { name: 'Go to sign in' }),
    ).toBeVisible();
    const persisted = await page.evaluate(() =>
      JSON.stringify([
        Object.entries(localStorage),
        Object.entries(sessionStorage),
        document.cookie,
      ]),
    );
    expect(
      persisted.includes(firstToken) || persisted.includes(secondToken),
      'No browser-persisted CSRF tokens',
    ).toBe(false);
  } finally {
    await pool.end();
    await other.close();
  }
});
