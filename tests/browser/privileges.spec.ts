import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext } from '@playwright/test';
import { seedGovernanceDelegation } from '../../apps/api/test/helpers/privileges';
import { previousTotpStep } from './totp-step';

const apiRequire = createRequire(resolve('apps/api/package.json'));
const { Pool } = apiRequire('pg');
const origin = 'http://127.0.0.1:3000';

function authenticatorCode(secret: string) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret]
    .map((character) =>
      alphabet.indexOf(character).toString(2).padStart(5, '0'),
    )
    .join('');
  const bytes = Buffer.from(
    (bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)),
  );
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(previousTotpStep()));
  const digest = createHmac('sha1', bytes).update(counter).digest();
  const offset = digest[digest.length - 1]! & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(
    6,
    '0',
  );
}

test('distinct synthetic browser actors request, independently approve, deny and lose delegated authority', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(120000);
  const reviewer = await browser.newContext({ baseURL: origin });
  const observer = await browser.newContext({ baseURL: origin });
  const pool = new Pool({
    connectionString: process.env.MIGRATION_DATABASE_URL,
  });

  async function post(actor: BrowserContext, path: string, data: object) {
    const csrf = await actor.request.get('/api/auth/csrf');
    return actor.request.post(path, {
      headers: { origin, 'x-csrf-token': (await csrf.json()).csrfToken },
      data,
    });
  }

  async function enrolled(actor: BrowserContext, name: string) {
    const userId = randomUUID();
    const personId = randomUUID();
    const email = `privilege-${randomUUID()}@example.invalid`;
    const token = randomBytes(32).toString('base64url');
    await pool.query('INSERT INTO person (id,display_name) VALUES ($1,$2)', [
      personId,
      name,
    ]);
    await pool.query(
      "INSERT INTO user_account (id,person_id,email_canonical,status) VALUES ($1,$2,$3,'INVITED')",
      [userId, personId, email],
    );
    // The suite activates every actor from one address; give each a fresh budget.
    await pool.query('DELETE FROM identity_attempt');
    await pool.query(
      "INSERT INTO action_token(id,user_id,purpose,token_hash,expires_at) VALUES ($1,$2,'INVITATION',$3,clock_timestamp()+interval '10 minutes')",
      [randomUUID(), userId, createHash('sha256').update(token).digest('hex')],
    );
    expect(
      (
        await post(actor, '/api/activation', {
          token,
          password: 'river lantern cotton orbit 472!',
        })
      ).status(),
    ).toBe(201);
    const enrollment = await post(actor, '/api/auth/enrollment', {});
    expect(enrollment.status()).toBe(201);
    expect(
      (
        await post(actor, '/api/auth/factor', {
          code: authenticatorCode((await enrollment.json()).secret),
          method: 'totp',
        })
      ).status(),
    ).toBe(201);
    return { userId, personId };
  }

  try {
    const requester = await enrolled(context, 'Synthetic privilege requester');
    const approver = await enrolled(reviewer, 'Synthetic independent reviewer');
    const target = await enrolled(observer, 'Synthetic privilege recipient');
    const organization = randomUUID();
    await pool.query(
      'INSERT INTO permission_organization(id,label) VALUES ($1,$2)',
      [organization, 'Synthetic privilege browser scope'],
    );
    const delegation = {
      family: 'ACADEMIC' as const,
      scopeType: 'ORG_UNIT' as const,
      scopeId: organization,
    };
    await seedGovernanceDelegation(pool, {
      userId: requester.userId,
      ...delegation,
    });
    const reviewerDelegation = await seedGovernanceDelegation(pool, {
      userId: approver.userId,
      ...delegation,
    });
    const reviewerPage = await reviewer.newPage();
    await page.goto('/privileges');
    await reviewerPage.goto('/privileges');
    await expect(
      page.getByRole('heading', { name: 'Request a privilege', exact: true }),
    ).toBeVisible();
    await expect(reviewerPage.getByText('No visible requests.')).toBeVisible();

    async function submitRequest(role = 'instructor') {
      await page
        .getByLabel('Target account', { exact: true })
        .fill(target.userId);
      await page.getByLabel('Role', { exact: true }).selectOption(role);
      const scopeOptions = await page
        .getByLabel('Scope', { exact: true })
        .locator('option')
        .allTextContents();
      const scopeIndex =
        scopeOptions.findIndex((label) => label.includes(organization)) - 1;
      expect(scopeIndex).toBeGreaterThanOrEqual(0);
      await page
        .getByLabel('Scope', { exact: true })
        .selectOption(String(scopeIndex));
      const expiry = new Date(Date.now() + 60 * 60 * 1000);
      const local = new Date(
        expiry.getTime() - expiry.getTimezoneOffset() * 60000,
      )
        .toISOString()
        .slice(0, 16);
      await page.getByLabel('Request expiry (your local time)').fill(local);
      await page
        .getByRole('button', { name: 'Submit immutable request' })
        .click();
      await expect(
        page.getByText('Immutable request recorded.', { exact: false }),
      ).toBeVisible();
      const requests = await (
        await context.request.get('/api/privileges/requests')
      ).json();
      return requests.items.find(
        (item: { status: string }) => item.status === 'PENDING',
      );
    }

    const first = await submitRequest();
    expect(first).toBeTruthy();
    const requestCard = page.getByRole('article', {
      name: `Request ${first.id}`,
      exact: true,
    });
    await requestCard
      .getByRole('button', { name: 'Approve exact request' })
      .click();
    await expect(
      page.getByText('Request unavailable or rejected.', { exact: false }),
    ).toBeVisible();
    await reviewerPage
      .getByRole('button', { name: 'Refresh current authority and requests' })
      .click();
    const reviewCard = reviewerPage.getByRole('article', {
      name: `Request ${first.id}`,
      exact: true,
    });
    await expect(
      reviewCard.getByText(target.userId, { exact: true }),
    ).toBeVisible();
    await reviewCard
      .getByRole('button', { name: 'Approve exact request' })
      .click();
    await expect(
      reviewerPage.getByRole('heading', {
        name: 'instructor — APPROVED',
        exact: true,
      }),
    ).toBeVisible();
    expect(
      (
        await post(reviewer, `/api/privileges/requests/${first.id}/decision`, {
          decision: 'APPROVE',
          expectedVersion: String(first.version),
          policyVersion: String(first.policyVersion),
        })
      ).status(),
    ).toBe(409);
    expect(
      (await observer.request.get('/api/privileges/requests')).status(),
    ).toBe(403);

    await page
      .getByRole('button', { name: 'Refresh current authority and requests' })
      .click();
    const second = await submitRequest('teaching_assistant');
    await reviewerPage
      .getByRole('button', { name: 'Refresh current authority and requests' })
      .click();
    await reviewerPage
      .getByRole('article', { name: `Request ${second.id}`, exact: true })
      .getByRole('button', { name: 'Deny exact request' })
      .click();
    await expect(
      reviewerPage.getByRole('heading', {
        name: 'teaching_assistant — DENIED',
        exact: true,
      }),
    ).toBeVisible();
    await pool.query(
      'UPDATE governance_delegation SET revoked_at=clock_timestamp() WHERE id=$1',
      [reviewerDelegation.id],
    );
    await reviewerPage
      .getByRole('button', { name: 'Refresh current authority and requests' })
      .click();
    await expect(
      reviewerPage.getByText('Request unavailable or rejected.', {
        exact: false,
      }),
    ).toBeVisible();
    await expect(
      reviewerPage.getByRole('heading', {
        name: 'Request a privilege',
        exact: true,
      }),
    ).toHaveCount(0);
    expect((await reviewer.request.get('/api/privileges')).status()).toBe(403);
    expect(
      (
        await context.request.post('/api/privileges/requests', { data: {} })
      ).status(),
    ).toBe(403);
  } finally {
    await pool.end();
    await reviewer.close();
    await observer.close();
  }
});
