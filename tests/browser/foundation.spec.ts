import { expect, test } from '@playwright/test';

test('foundation page clearly distinguishes verification from authentication', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText(
    'Learning comes next',
  );
  await page.getByRole('button', { name: 'Run local check' }).click();
  await expect(page.getByRole('status')).toContainText('check passed');
  await expect(page.getByRole('status')).toContainText('not authentication');
});

test('home page presents Simpsons University with synthetic data and no planned-notice claim', async ({
  page,
}) => {
  await page.goto('/');
  // The footer sits inside <main>, so it carries no contentinfo landmark.
  const footer = page.locator('footer');
  await expect(footer).toContainText('Simpsons University');
  await expect(footer).toContainText('synthetic data only');
  await expect(page.getByRole('main')).not.toContainText(
    'required Arabic notices planned',
  );
});

test('same-origin forwarding keeps anonymous CSRF state isolated between browsers', async ({
  browser,
}) => {
  const first = await browser.newContext();
  const second = await browser.newContext();
  try {
    const firstResponse = await first.request.get(
      'http://127.0.0.1:3000/api/local-probe/csrf',
    );
    const secondResponse = await second.request.get(
      'http://127.0.0.1:3000/api/local-probe/csrf',
    );
    const firstToken = (await firstResponse.json()).csrfToken as string;
    const secondToken = (await secondResponse.json()).csrfToken as string;
    expect(firstToken).not.toBe(secondToken);
    const valid = await first.request.post(
      'http://127.0.0.1:3000/api/local-probe/echo',
      {
        headers: {
          origin: 'http://127.0.0.1:3000',
          'x-csrf-token': firstToken,
        },
      },
    );
    expect(valid.status()).toBe(201);
    const crossed = await second.request.post(
      'http://127.0.0.1:3000/api/local-probe/echo',
      {
        headers: {
          origin: 'http://127.0.0.1:3000',
          'x-csrf-token': firstToken,
        },
      },
    );
    expect(crossed.status()).toBe(403);
    expect(
      (await first.cookies()).find(
        (cookie) => cookie.name === 'aegis.local-session',
      )?.httpOnly,
    ).toBe(true);
  } finally {
    await first.close();
    await second.close();
  }
});
