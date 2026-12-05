import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from '@playwright/test';

const mailpit = 'http://127.0.0.1:58025';
const invitationSuccess =
  'Invitation processed. If the address can receive one, an activation link arrives in the local mailbox.';
const activationRejected =
  'Request rejected. Check your password, or ask your support officer for help.';

async function activationLink(request: APIRequestContext, email: string) {
  let messageId = '';
  await expect
    .poll(
      async () => {
        const response = await request.get(`${mailpit}/api/v1/search`, {
          params: { query: `to:${email}` },
        });
        if (!response.ok()) return false;
        const result = await response.json();
        messageId = result.messages?.[0]?.ID ?? '';
        return Boolean(messageId);
      },
      {
        message: 'Synthetic invitation is delivered to isolated local mail',
        timeout: 20000,
      },
    )
    .toBe(true);
  const response = await request.get(`${mailpit}/api/v1/message/${messageId}`);
  expect(response.ok()).toBe(true);
  const message = await response.json();
  const link = String(message.Text).match(
    /http:\/\/127\.0\.0\.1:3000\/activate#token=[A-Za-z0-9_-]+/,
  )?.[0];
  expect(
    Boolean(link),
    'Local mail contains a fragment-only activation link',
  ).toBe(true);
  if (!link) throw new Error('Local activation link missing');
  return link;
}

async function openActivation(page: Page, link: string) {
  const response = await page.goto(link);
  expect(response?.status(), 'Activation page must load').toBe(200);
  // The form stays disabled until the client component reads the fragment
  // token, and this stack compiles routes on demand behind the edge, so a 5 s
  // default expect timeout is a bet on the dev server rather than a statement
  // about the control. The rest of this file already budgets 20 s for one
  // local round trip.
  await expect(page.getByLabel('New password')).toBeEnabled({
    timeout: 20000,
  });
  await expect.poll(() => new URL(page.url()).hash === '').toBe(true);
  expect(new URL(page.url()).pathname).toBe('/activate');
}

async function forbiddenInvitation(page: Page, email: string) {
  const response = await page.evaluate(async (syntheticEmail) => {
    const csrf = await fetch('/api/local-probe/csrf', { cache: 'no-store' });
    const { csrfToken } = await csrf.json();
    const result = await fetch('/api/invitations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-csrf-token': csrfToken,
      },
      body: JSON.stringify({
        email: syntheticEmail,
        displayName: 'Synthetic denied user',
      }),
    });
    return result.status;
  }, email);
  expect(response).toBe(403);
}

test('managed invitation reaches local mail, activates once, and never grants operator authority', async ({
  page,
  browser,
  request,
}) => {
  test.setTimeout(90000);
  const email = `invitation-${randomUUID()}@example.invalid`;
  const deniedEmail = `denied-${randomUUID()}@example.invalid`;
  const credential = (
    await readFile('.local/operator-credential', 'utf8')
  ).trim();
  expect(
    Boolean(credential),
    'Seed generated a local operator capability',
  ).toBe(true);
  const other = await browser.newContext({ baseURL: 'http://127.0.0.1:3000' });
  try {
    const invited = await other.newPage();
    await invited.goto('/invitations');
    await expect(
      invited.getByRole('button', { name: 'Send invitation' }),
    ).toHaveCount(0);
    await forbiddenInvitation(invited, deniedEmail);

    await page.goto('/invitations');
    await expect(page.getByLabel('Local demonstration notice')).toContainText(
      'synthetic data',
    );
    // Arabic notices are off by default and follow the header toggle.
    const arabic = page.locator('[lang="ar"][dir="rtl"]');
    await expect(arabic).toBeHidden();
    const toggle = page.getByRole('button', { name: /Arabic notices/ });
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(arabic).toBeVisible();
    await page.reload();
    await expect(arabic).toBeVisible();
    await page.getByRole('button', { name: /Arabic notices/ }).click();
    await expect(arabic).toBeHidden();
    await expect(page.getByLabel('Local operator capability')).toHaveAttribute(
      'type',
      'password',
    );
    await page
      .getByLabel('Local operator capability')
      .fill('invalid-local-capability');
    await page.getByRole('button', { name: 'Authorize operator' }).click();
    await expect(page.getByRole('region').getByRole('alert')).toContainText(
      'Request rejected.',
    );
    await expect(page.getByRole('region').getByRole('alert')).toBeFocused();
    await expect(page.getByLabel('Local operator capability')).toHaveValue('');
    await page.getByLabel('Local operator capability').fill(credential);
    await page.getByRole('button', { name: 'Authorize operator' }).click();
    await expect(page.getByRole('status')).toContainText(
      'Local operator ready.',
    );
    await expect(page.getByRole('status')).toBeFocused();
    await expect(page.getByLabel('Local operator capability')).toHaveCount(0);

    await page.getByLabel('Synthetic email address').fill(email);
    await page
      .getByLabel('Display name', { exact: true })
      .fill('Synthetic invited learner');
    const invitationResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/invitations') &&
        response.request().method() === 'POST',
    );
    await page.getByRole('button', { name: 'Send invitation' }).click();
    expect((await invitationResponse).status()).toBe(201);
    await expect(page.getByRole('status')).toHaveText(invitationSuccess);
    await expect(page.getByRole('status')).toBeFocused();
    const link = await activationLink(request, email);

    await page.getByLabel('Synthetic email address').fill(email);
    await page
      .getByLabel('Display name', { exact: true })
      .fill('Synthetic duplicate');
    await page.getByRole('button', { name: 'Send invitation' }).click();
    await expect(page.getByRole('status')).toHaveText(invitationSuccess);

    await openActivation(invited, link);
    const password = invited.getByLabel('New password');
    await expect(password).toHaveAccessibleDescription(
      /15 to 128 characters long/,
    );
    await expect(password).toHaveAttribute('type', 'password');
    await expect(password).toHaveAttribute('autocomplete', 'new-password');
    await invited.getByRole('button', { name: 'Set password' }).click();
    await expect(password).toBeFocused();
    expect(
      await password.evaluate(
        (input: HTMLInputElement) => input.validity.valueMissing,
      ),
    ).toBe(true);

    for (const invalidPassword of ['short', 'password123456789']) {
      await password.fill(invalidPassword);
      const rejectedResponse = invited.waitForResponse(
        (response) =>
          response.url().endsWith('/api/activation') &&
          response.request().method() === 'POST',
      );
      await invited.getByRole('button', { name: 'Set password' }).click();
      const rejected = await rejectedResponse;
      expect(rejected.status()).toBe(400);
      expect(await rejected.json()).toEqual({ status: 'request-rejected' });
      await expect(invited.getByRole('region').getByRole('alert')).toHaveText(
        activationRejected,
      );
      await expect(
        invited.getByRole('region').getByRole('alert'),
      ).toBeFocused();
      await expect(password).toHaveValue('');
      await expect(password).toHaveAccessibleDescription(
        new RegExp('Request rejected'),
      );
    }

    await password.fill(`Synthetic!${randomUUID()}-unique`);
    const activationResponse = invited.waitForResponse(
      (response) =>
        response.url().endsWith('/api/activation') &&
        response.request().method() === 'POST',
    );
    await invited.getByRole('button', { name: 'Set password' }).click();
    const activated = await activationResponse;
    expect(activated.status()).toBe(201);
    expect(await activated.json()).toEqual({
      status: 'mfa-required',
      authenticated: false,
    });
    await expect(invited.getByRole('status')).toContainText(
      'You are not signed in',
    );
    await expect(invited.getByRole('status')).toBeFocused();
    await expect(password).toHaveCount(0);
    await forbiddenInvitation(invited, deniedEmail);

    const replay = await other.newPage();
    await openActivation(replay, link);
    await replay
      .getByLabel('New password')
      .fill(`Synthetic!${randomUUID()}-replay`);
    const replayResponse = replay.waitForResponse(
      (response) =>
        response.url().endsWith('/api/activation') &&
        response.request().method() === 'POST',
    );
    await replay.getByRole('button', { name: 'Set password' }).click();
    const replayed = await replayResponse;
    expect(replayed.status()).toBe(400);
    expect(await replayed.json()).toEqual({ status: 'request-rejected' });
    await expect(replay.getByRole('region').getByRole('alert')).toHaveText(
      activationRejected,
    );
    await expect(replay.getByRole('region').getByRole('alert')).toBeFocused();
  } finally {
    await other.close();
  }
});

test('missing activation fragments give a focused generic error without a usable password form', async ({
  page,
}) => {
  await page.goto('/activate#unrelated=not-a-token');
  await expect(page.getByRole('region').getByRole('alert')).toHaveText(
    activationRejected,
  );
  await expect(page.getByRole('region').getByRole('alert')).toBeFocused();
  await expect(page.getByLabel('New password')).toBeDisabled();
  await expect.poll(() => new URL(page.url()).hash === '').toBe(true);
});
