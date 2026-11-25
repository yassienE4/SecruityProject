import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { previousTotpStep } from './totp-step';

const apiRequire = createRequire(resolve('apps/api/package.json'));
const { Pool } = apiRequire('pg');
const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';
const day = 86_400_000;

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

/**
 * The two claims the retention and rights workflow exists to keep apart, driven
 * through the real browser:
 *
 *   * an approved erasure closes *access* and leaves every retained row;
 *   * the retention sweep ends access to an expired evaluator profile and never
 *     becomes a path to continued access or to deleted history.
 */
test('privacy requests close access without deleting history, and retention ends access', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(300000);
  const reviewerContext = await browser.newContext({ baseURL: origin });
  const subjectContext = await browser.newContext({ baseURL: origin });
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

  async function enrol(actor: BrowserContext, name: string) {
    const userId = randomUUID();
    const personId = randomUUID();
    const email = `privacy-${randomUUID()}@example.invalid`;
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
    const enrolment = await post(actor, '/api/auth/enrollment', {});
    expect(enrolment.status()).toBe(201);
    const secret: string = (await enrolment.json()).secret;
    expect(
      (
        await post(actor, '/api/auth/factor', {
          code: authenticatorCode(secret),
          method: 'totp',
        })
      ).status(),
    ).toBe(201);
    return { userId, personId, email };
  }

  /** Exactly the catalogued governance actions under one reviewed role. */
  async function grant(userId: string, role: string, actions: string[]) {
    const assignmentId = randomUUID();
    await pool.query(
      `INSERT INTO role(id,code) VALUES ($1,$2)
       ON CONFLICT(code) DO NOTHING`,
      [randomUUID(), role],
    );
    await pool.query(
      `INSERT INTO role_assignment(id,user_id,role_id,scope_type,valid_from)
       VALUES ($1,$2,(SELECT id FROM role WHERE code=$3),'UNIVERSITY',clock_timestamp())`,
      [assignmentId, userId, role],
    );
    for (const action of actions)
      await pool.query(
        `INSERT INTO permission_grant(id,assignment_id,action,resource_kind)
         VALUES ($1,$2,$3,'governance')`,
        [randomUUID(), assignmentId, action],
      );
  }

  async function openPrivacy(actor: Page) {
    await actor.goto('/privacy');
    await expect(
      actor.getByRole('heading', {
        name: 'Privacy requests and retention',
        exact: true,
      }),
    ).toBeVisible();
  }

  async function recordRequest(actor: Page, email: string, kind: string) {
    await actor.getByLabel('Account email').first().fill(email);
    await actor.getByLabel('Requested right').selectOption(kind);
    await actor
      .getByLabel('How the person was recognised')
      .selectOption('TELEPHONE_CALLBACK');
    await actor
      .getByLabel('Pre-established channel already on record')
      .selectOption('REGISTRY_TELEPHONE');
    await actor.getByRole('button', { name: 'Record request' }).click();
  }

  try {
    // An auditor records and operates; a designated authority reviews. Two
    // different people, because ending access needs a reviewer who is neither the
    // subject nor the recorder.
    const auditor = await enrol(context, 'Synthetic privacy auditor');
    const reviewer = await enrol(
      reviewerContext,
      'Synthetic designated authority',
    );
    const subject = await enrol(
      subjectContext,
      'Synthetic privacy subject with history',
    );
    await grant(auditor.userId, 'auditor', [
      'privacy.record',
      'privacy.read',
      'privacy.review',
      'retention.operate',
    ]);
    await grant(reviewer.userId, 'designated_authority', [
      'privacy.read',
      'privacy.review',
    ]);

    // A retained academic record for the subject: one published revision that the
    // closure must not touch.
    const publicationId = randomUUID();
    await pool.query(
      `INSERT INTO audit_event(id, action, target_id, correlation_id, outcome)
       VALUES ($1,'synthetic.retained',$2,gen_random_uuid(),'success')`,
      [publicationId, subject.userId],
    );

    // ---- Recording and reviewing through the form -------------------------
    await openPrivacy(page);
    // A fast submit must never put an account email in the URL. The privacy
    // workflow is client-rendered: before the queue loads, the server HTML holds
    // no submittable form at all, so there is nothing a pre-hydration submit
    // could fall back to. Prove that with JavaScript off.
    const plain = await browser.newContext({
      baseURL: origin,
      javaScriptEnabled: false,
    });
    try {
      const bare = await plain.newPage();
      await bare.goto('/privacy');
      await expect(
        bare.getByRole('heading', {
          name: 'Privacy requests and retention',
          exact: true,
        }),
      ).toBeVisible();
      expect(await bare.locator('form').count()).toBe(0);
    } finally {
      await plain.close();
    }
    // Once the queue has loaded, every form it renders posts.
    await expect(
      page.getByRole('form', { name: 'Record a verified rights request' }),
    ).toBeVisible();
    const methods = await page
      .locator('form')
      .evaluateAll((nodes) =>
        nodes.map((form) =>
          (form.getAttribute('method') ?? 'get').toUpperCase(),
        ),
      );
    expect(methods.length).toBeGreaterThan(0);
    expect(methods).not.toContain('GET');

    await recordRequest(page, subject.email, 'ERASURE');
    await expect(
      page.getByText('Request recorded as pending review.', { exact: false }),
    ).toBeVisible();
    await expect(
      page.getByRole('heading', {
        name: 'ERASURE — PENDING_REVIEW',
        exact: true,
      }),
    ).toBeVisible();
    // The queue shows no subject identity at all.
    expect(await page.locator('body').innerText()).not.toContain(subject.email);

    // The subject's session is still live: recording is not a decision.
    expect(
      (await (await subjectContext.request.get('/api/auth/session')).json())
        .status,
    ).toBe('authenticated');

    // ---- The independent reviewer approves, then completes ----------------
    const reviewerPage = await reviewerContext.newPage();
    await openPrivacy(reviewerPage);
    // A reviewer without `privacy.record` cannot use the recording form.
    expect(
      await reviewerPage
        .getByRole('button', { name: 'Record request' })
        .isDisabled(),
    ).toBe(true);
    const card = reviewerPage
      .getByRole('article', { name: /Privacy request / })
      .first();
    await expect(card).toBeVisible();
    await card
      .getByRole('button', { name: 'Approve with the fixed outcome' })
      .click();
    await expect(
      reviewerPage.getByText('Approval recorded with the fixed outcome', {
        exact: false,
      }),
    ).toBeVisible();
    await card
      .getByRole('button', { name: 'Complete: close access only' })
      .click();
    await expect(
      reviewerPage.getByText('Completed. Access to the account is closed', {
        exact: false,
      }),
    ).toBeVisible();

    // Access is gone, and nothing retained was deleted.
    expect(
      (
        await pool.query('SELECT status FROM user_account WHERE id=$1', [
          subject.userId,
        ])
      ).rows[0].status,
    ).toBe('CLOSED');
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS total FROM person WHERE id=$1',
          [subject.personId],
        )
      ).rows[0].total,
    ).toBe(1);
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS total FROM audit_event WHERE id=$1',
          [publicationId],
        )
      ).rows[0].total,
    ).toBe(1);
    // The subject's own browser session is dead: the next session read reports
    // `anonymous`, and a protected probe is refused. A closed account cannot
    // reach retained history through a live tab.
    expect(
      (await (await subjectContext.request.get('/api/auth/session')).json())
        .status,
    ).toBe('anonymous');
    expect(
      (
        await subjectContext.request.get(
          '/api/permission-probe/resources?kind=learning',
        )
      ).status(),
    ).toBe(403);

    // ---- Retention ends access to an expired evaluator profile ------------
    // A separate evaluator whose final discussion is past the 30-day period.
    const expired = await enrol(subjectContext, 'Synthetic expired evaluator');
    await pool.query(
      `INSERT INTO evaluator_profile(user_id, final_discussion_at, created_by)
       VALUES ($1,$2,$3)`,
      [expired.userId, new Date(Date.now() - 40 * day), auditor.userId],
    );

    await openPrivacy(page);
    await page
      .getByRole('button', { name: 'Refresh requests and retention status' })
      .click();
    await page
      .getByRole('button', { name: 'Run bounded retention sweep' })
      .click();
    await expect(
      page.getByText('Bounded sweep completed', { exact: false }),
    ).toBeVisible();
    expect(
      (
        await pool.query('SELECT status FROM user_account WHERE id=$1', [
          expired.userId,
        ])
      ).rows[0].status,
    ).toBe('CLOSED');
    // The evaluator row and the person remain: closure is not deletion.
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS total FROM evaluator_profile WHERE user_id=$1',
          [expired.userId],
        )
      ).rows[0].total,
    ).toBe(1);
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS total FROM person WHERE id=$1',
          [expired.personId],
        )
      ).rows[0].total,
    ).toBe(1);
    // A second press is observably a no-op.
    await page
      .getByRole('button', { name: 'Run bounded retention sweep' })
      .click();
    await expect(
      page.getByText('found nothing to reclaim', { exact: false }),
    ).toBeVisible();
    // And the recorded periods are shown as configuration.
    const periods = page.getByRole('heading', {
      name: 'Retention configuration and evidence',
      exact: true,
    });
    await expect(periods).toBeVisible();
    const terms = page.locator('dt');
    await expect(terms.filter({ hasText: 'Access log' })).toHaveCount(1);
    await expect(
      terms.filter({ hasText: 'Evaluator profile after final discussion' }),
    ).toHaveCount(1);
    await expect(
      page.getByText('14 days', { exact: true }).first(),
    ).toBeVisible();
  } finally {
    await context.close();
    await reviewerContext.close();
    await subjectContext.close();
    await pool.end();
  }
});
