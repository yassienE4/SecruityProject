import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext } from '@playwright/test';
import { previousTotpStep } from './totp-step';

const apiRequire = createRequire(resolve('apps/api/package.json'));
const { Pool } = apiRequire('pg');
const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';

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

// ASVS v5.0.0-7.4.4 (#31): sign-out was offered only on /mfa.
test('every authenticated page offers a keyboard-reachable sign out that ends the session', async ({
  page,
  context,
}) => {
  test.setTimeout(120000);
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
  try {
    const userId = randomUUID();
    const personId = randomUUID();
    const token = randomBytes(32).toString('base64url');
    await pool.query('INSERT INTO person (id,display_name) VALUES ($1,$2)', [
      personId,
      'Synthetic sign-out learner',
    ]);
    await pool.query(
      "INSERT INTO user_account (id,person_id,email_canonical,status) VALUES ($1,$2,$3,'INVITED')",
      [userId, personId, `sign-out-${userId}@example.invalid`],
    );
    await pool.query('DELETE FROM identity_attempt');
    await pool.query(
      "INSERT INTO action_token(id,user_id,purpose,token_hash,expires_at) VALUES ($1,$2,'INVITATION',$3,clock_timestamp()+interval '10 minutes')",
      [randomUUID(), userId, createHash('sha256').update(token).digest('hex')],
    );
    expect(
      (await post(context, '/api/activation', { token, password })).status(),
    ).toBe(201);
    const enrollment = await post(context, '/api/auth/enrollment', {});
    expect(
      (
        await post(context, '/api/auth/factor', {
          code: authenticatorCode((await enrollment.json()).secret),
          method: 'totp',
        })
      ).status(),
    ).toBe(201);

    // Anonymous pages offer no sign-out.
    const anonymous = await context.browser()!.newContext({ baseURL: origin });
    const stranger = await anonymous.newPage();
    await stranger.goto('/announcements');
    await expect(
      stranger.getByRole('button', { name: 'Sign out' }),
    ).toHaveCount(0);
    // Signed out, the side navigation offers only public pages.
    const strangerNav = stranger.getByRole('navigation', { name: 'Sections' });
    await expect(
      strangerNav.getByRole('link', { name: 'Verify a transcript' }),
    ).toBeVisible();
    await expect(
      strangerNav.getByRole('link', { name: 'Announcements' }),
    ).toHaveCount(0);
    await anonymous.close();

    for (const path of ['/', '/announcements', '/materials', '/privacy']) {
      await page.goto(path);
      await expect(
        page.getByRole('navigation', { name: 'Account' }).getByRole('button', {
          name: 'Sign out',
        }),
        path,
      ).toBeVisible();
    }

    // From an ordinary page, by keyboard only.
    await page.goto('/materials');
    const signOut = page
      .getByRole('navigation', { name: 'Account' })
      .getByRole('button', { name: 'Sign out' });
    await signOut.focus();
    await page.keyboard.press('Enter');
    // The private page is replaced, not left on screen (ASVS v5.0.0-14.3.1).
    await page.waitForURL('**/sign-in');
    await expect(page.getByLabel('Email address')).toBeVisible();
    expect(
      await (await context.request.get('/api/auth/session')).json(),
    ).toEqual({ status: 'anonymous' });
  } finally {
    await pool.end();
  }
});
