import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { seedRecoveryAuthority } from '../../apps/api/test/helpers/recovery';
import { previousTotpStep } from './totp-step';

const apiRequire = createRequire(resolve('apps/api/package.json'));
const { Pool } = apiRequire('pg');
const origin = 'http://127.0.0.1:3000';
const mailpit = 'http://127.0.0.1:58025';
const password = 'river lantern cotton orbit 472!';
const replacement = 'harbour tundra violet compass 518!';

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

test('assisted recovery stays restricted until fresh MFA and privileged recovery needs a second person', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(240000);
  const reviewer = await browser.newContext({ baseURL: origin });
  const target = await browser.newContext({ baseURL: origin });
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

  async function enroll(actor: BrowserContext, name: string) {
    const userId = randomUUID();
    const personId = randomUUID();
    const email = `recovery-${randomUUID()}@example.invalid`;
    const invitation = randomBytes(32).toString('base64url');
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
      [
        randomUUID(),
        userId,
        createHash('sha256').update(invitation).digest('hex'),
      ],
    );
    expect(
      (
        await post(actor, '/api/activation', { token: invitation, password })
      ).status(),
    ).toBe(201);
    const enrollment = await post(actor, '/api/auth/enrollment', {});
    expect(enrollment.status()).toBe(201);
    const secret: string = (await enrollment.json()).secret;
    expect(
      (
        await post(actor, '/api/auth/factor', {
          code: authenticatorCode(secret),
          method: 'totp',
        })
      ).status(),
    ).toBe(201);
    return { userId, personId, email, secret };
  }

  async function recoveryLink(email: string) {
    let messageId = '';
    await expect
      .poll(
        async () => {
          const response = await context.request.get(
            `${mailpit}/api/v1/search`,
            { params: { query: `to:${email}` } },
          );
          if (!response.ok()) return false;
          const result = await response.json();
          messageId = result.messages?.[0]?.ID ?? '';
          return Boolean(messageId);
        },
        { message: 'Local recovery mail delivered', timeout: 30000 },
      )
      .toBe(true);
    const message = await (
      await context.request.get(`${mailpit}/api/v1/message/${messageId}`)
    ).json();
    const link = String(message.Text).match(
      /http:\/\/127\.0\.0\.1:3000\/recovery\/complete#token=[A-Za-z0-9_-]{43}/,
    )?.[0];
    expect(link).toBeTruthy();
    return link!;
  }

  async function openQueue(actor: Page) {
    await actor.goto('/recovery');
    await expect(
      actor.getByRole('heading', {
        name: 'Record known-person verification',
        exact: true,
      }),
    ).toBeVisible();
  }

  async function recordRecovery(
    actor: Page,
    email: string,
    method: string,
    channel: string,
  ) {
    await actor.getByLabel('Account email').first().fill(email);
    await actor
      .getByLabel('How the person was recognised')
      .selectOption(method);
    await actor
      .getByLabel('Pre-established channel already on record')
      .selectOption(channel);
    await actor
      .getByRole('button', { name: 'Record known-person verification' })
      .click();
    await expect(
      actor.getByText('Known-person verification recorded.', { exact: false }),
    ).toBeVisible();
  }

  try {
    // Three synthetic people, each in its own cookie jar: a support officer, an
    // independent designated authority, and the recovering account. The target
    // and reviewer contexts are reused later only after their work is finished.
    const support = await enroll(context, 'Synthetic support officer');
    const authority = await enroll(reviewer, 'Synthetic designated authority');
    const student = await enroll(target, 'Synthetic recovering student');
    // Only the exact catalogued actions are granted to the support officer.
    const supportAssignment = randomUUID();
    await pool.query(
      "INSERT INTO role(id,code) VALUES ($1,'student_support') ON CONFLICT(code) DO NOTHING",
      [randomUUID()],
    );
    await pool.query(
      "INSERT INTO role_assignment(id,user_id,role_id,scope_type,valid_from) VALUES ($1,$2,(SELECT id FROM role WHERE code='student_support'),'UNIVERSITY',clock_timestamp())",
      [supportAssignment, support.userId],
    );
    for (const action of ['recovery.record', 'recovery.read'])
      await pool.query(
        "INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,$3,'governance')",
        [randomUUID(), supportAssignment, action],
      );
    await seedRecoveryAuthority(pool, { userId: authority.userId });

    // ---- Ordinary assisted recovery through the real browser path ----------
    await openQueue(page);
    await recordRecovery(
      page,
      student.email,
      'TELEPHONE_CALLBACK',
      'REGISTRY_TELEPHONE',
    );
    // Ordinary recovery is approved at recording and enters the restricted state.
    await expect(
      page.getByRole('heading', { name: 'APPROVED — ordinary', exact: true }),
    ).toBeVisible();

    // The recovering user's existing browser session is already dead.
    expect(
      (await (await target.request.get('/api/auth/session')).json()).status,
    ).toBe('anonymous');
    expect(
      (
        await target.request.get(
          '/api/permission-probe/resources?kind=learning',
        )
      ).status(),
    ).toBe(403);
    const restricted = (
      await pool.query('SELECT status FROM user_account WHERE id=$1', [
        student.userId,
      ])
    ).rows[0].status;
    expect(restricted).toBe('RECOVERY_HOLD');

    const link = await recoveryLink(student.email);
    const targetPage = await target.newPage();
    await targetPage.goto(link.slice(origin.length));
    await targetPage
      .getByLabel('New password', { exact: true })
      .fill(replacement);
    await targetPage.getByRole('button', { name: 'Set new password' }).click();
    await expect(
      targetPage.getByText('Password changed.', { exact: false }),
    ).toBeVisible();
    // Still restricted: no learning access before a fresh verified factor.
    expect(
      (await (await target.request.get('/api/auth/session')).json()).status,
    ).toBe('mfa-enrollment');
    expect(
      (
        await target.request.get(
          '/api/permission-probe/resources?kind=learning',
        )
      ).status(),
    ).toBe(403);
    // The mailed link is single-use even when replayed from the browser.
    const replay = await post(target, '/api/recovery/complete', {
      token: link.split('token=')[1],
      password: replacement,
    });
    expect(replay.status()).toBe(400);

    // Fresh MFA enrollment is the only way out of the restricted state.
    await targetPage.goto('/mfa');
    await targetPage
      .getByRole('button', { name: 'Set up authenticator' })
      .click();
    const secret = await targetPage
      .locator('[aria-label="Manual setup secret"]')
      .textContent();
    expect(secret?.trim()).toBeTruthy();
    await targetPage
      .getByLabel('Authenticator code', { exact: true })
      .fill(authenticatorCode(secret!.trim()));
    await targetPage.getByRole('button', { name: 'Verify MFA' }).click();
    await expect
      .poll(
        async () =>
          (await (await target.request.get('/api/auth/session')).json()).status,
        { timeout: 20000 },
      )
      .toBe('authenticated');

    // ---- Privileged recovery requires an independent person ----------------
    const privileged = await enroll(target, 'Synthetic privileged target');
    await pool.query(
      "INSERT INTO role(id,code) VALUES ($1,'security_officer') ON CONFLICT(code) DO NOTHING",
      [randomUUID()],
    );
    await pool.query(
      "INSERT INTO role_assignment(id,user_id,role_id,scope_type,valid_from) VALUES ($1,$2,(SELECT id FROM role WHERE code='security_officer'),'UNIVERSITY',clock_timestamp())",
      [randomUUID(), privileged.userId],
    );
    await page
      .getByRole('button', {
        name: 'Refresh current authority and recovery queue',
      })
      .click();
    await recordRecovery(page, privileged.email, 'IN_PERSON', 'IN_PERSON_DESK');
    // A different, currently authorised person exists, so the request waits for
    // that decision rather than being released by the officer who recorded it.
    await expect(
      page.getByRole('heading', {
        name: 'PENDING_APPROVAL — privileged',
        exact: true,
      }),
    ).toBeVisible();
    const pending = await (
      await context.request.get('/api/recovery/requests')
    ).json();
    const requestId: string = pending.items.find(
      (item: { status: string }) => item.status === 'PENDING_APPROVAL',
    ).id;
    expect(requestId).toBeTruthy();

    // Give the recording officer the approval action too, so the refusal is
    // about being the same person rather than about a missing grant.
    const selfApproval = randomUUID();
    await pool.query(
      "INSERT INTO role_assignment(id,user_id,role_id,scope_type,valid_from) VALUES ($1,$2,(SELECT id FROM role WHERE code='designated_authority'),'UNIVERSITY',clock_timestamp())",
      [selfApproval, support.userId],
    );
    await pool.query(
      "INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,'recovery.approve','governance')",
      [randomUUID(), selfApproval],
    );
    await page
      .getByRole('button', {
        name: 'Refresh current authority and recovery queue',
      })
      .click();
    const ownCard = page.getByRole('article', {
      name: `Recovery request ${requestId}`,
      exact: true,
    });
    await expect(ownCard).toBeVisible();
    await ownCard
      .getByRole('button', { name: 'Approve exact recovery' })
      .click();
    await expect(
      page.getByText('Request unavailable or rejected.', { exact: false }),
    ).toBeVisible();
    // Two accounts of one person are still one person: the server refuses.
    expect(
      (
        await post(context, `/api/recovery/requests/${requestId}/decision`, {
          decision: 'APPROVE',
          expectedVersion: '0',
          expectedStatus: 'PENDING_APPROVAL',
        })
      ).status(),
    ).toBe(403);
    expect(
      (
        await pool.query('SELECT status FROM recovery_request WHERE id=$1', [
          requestId,
        ])
      ).rows[0].status,
    ).toBe('PENDING_APPROVAL');

    // The independent authority approves in its own isolated browser context.
    const reviewerPage = await reviewer.newPage();
    await openQueue(reviewerPage);
    const card = reviewerPage.getByRole('article', {
      name: `Recovery request ${requestId}`,
      exact: true,
    });
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Approve exact recovery' }).click();
    await expect(
      reviewerPage.getByRole('heading', {
        name: 'APPROVED — privileged',
        exact: true,
      }),
    ).toBeVisible();
    // Repeated approval of the committed decision is a stale-version conflict.
    expect(
      (
        await post(reviewer, `/api/recovery/requests/${requestId}/decision`, {
          decision: 'APPROVE',
          expectedVersion: '0',
          expectedStatus: 'PENDING_APPROVAL',
        })
      ).status(),
    ).toBe(409);
    await reviewerPage.close();

    // ---- Immediate suspension denial on the very next request --------------
    const suspendTarget = await enroll(target, 'Synthetic suspension target');
    expect(
      (
        await target.request.get(
          '/api/permission-probe/resources?kind=learning',
        )
      ).status(),
    ).toBe(200);
    const security = await enroll(reviewer, 'Synthetic security officer');
    const securityAssignment = randomUUID();
    await pool.query(
      "INSERT INTO role_assignment(id,user_id,role_id,scope_type,valid_from) VALUES ($1,$2,(SELECT id FROM role WHERE code='security_officer'),'UNIVERSITY',clock_timestamp())",
      [securityAssignment, security.userId],
    );
    for (const action of ['account.suspend', 'recovery.read'])
      await pool.query(
        "INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,$3,'governance')",
        [randomUUID(), securityAssignment, action],
      );
    const securityPage = await reviewer.newPage();
    await openQueue(securityPage);
    const suspendForm = securityPage.getByRole('form', {
      name: 'Suspend an account',
      exact: true,
    });
    await suspendForm.getByLabel('Account email').fill(suspendTarget.email);
    await suspendForm.getByLabel('Reason').selectOption('SECURITY_INCIDENT');
    await suspendForm
      .getByLabel('Current status you expect')
      .selectOption('ACTIVE');
    await securityPage
      .getByRole('button', { name: 'Suspend this account' })
      .click();
    await expect(
      securityPage.getByText('Suspension recorded.', { exact: false }),
    ).toBeVisible();
    // Immediate denial through the same cookie jar, without relogin.
    expect(
      (await (await target.request.get('/api/auth/session')).json()).status,
    ).toBe('anonymous');
    expect(
      (
        await target.request.get(
          '/api/permission-probe/resources?kind=learning',
        )
      ).status(),
    ).toBe(403);
    // A support-only officer cannot suspend, and a held/suspended account is
    // never a password problem.
    expect(
      (
        await post(context, '/api/accounts/lifecycle/close', {
          accountEmail: suspendTarget.email,
          reason: 'SECURITY_INCIDENT',
          expectedStatus: 'SUSPENDED',
        })
      ).status(),
    ).toBe(403);
  } finally {
    await pool.end();
    await reviewer.close();
    await target.close();
  }
});
