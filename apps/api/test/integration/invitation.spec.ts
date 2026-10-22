import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { verify } from 'argon2';
import request from 'supertest';
import { createApplication } from '../../src/create-app';
import { readEnvironment } from '../../src/environment';
import { createInvitationMailDispatcher } from '../../src/invitation-mail';
import { tokenDigest } from '../../src/invitation-crypto';

describe('managed synthetic invitations through Nest and PostgreSQL', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let mail: ReturnType<typeof createInvitationMailDispatcher>;
  const password = 'river lantern cotton orbit 472!';
  beforeAll(async () => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable environment required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    runtime = await createApplication();
    mail = createInvitationMailDispatcher();
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM identity_attempt');
  });
  afterAll(async () => {
    await mail?.close();
    await runtime?.close();
    await admin?.end();
  });

  async function actor(
    browser = request.agent(runtime.application.getHttpServer()),
  ) {
    const token = (await browser.get('/api/local-probe/csrf')).body.csrfToken;
    return {
      browser,
      post: (path: string, body: object) =>
        browser
          .post(path)
          .set('origin', 'http://127.0.0.1:3000')
          .set('x-csrf-token', token)
          .send(body),
    };
  }

  async function operator() {
    const initial = await actor();
    await initial
      .post('/api/invitations/operator', {
        credential: readFileSync(
          resolve(__dirname, '../../../../.local/operator-credential'),
          'utf8',
        ).trim(),
      })
      .expect(201);
    const csrf = (await initial.browser.get('/api/local-probe/csrf')).body
      .csrfToken;
    return {
      browser: initial.browser,
      post: (path: string, body: object) =>
        initial.browser
          .post(path)
          .set('origin', 'http://127.0.0.1:3000')
          .set('x-csrf-token', csrf)
          .send(body),
    };
  }

  async function invite(deliver = true) {
    const manager = await operator();
    const email = `synthetic-${randomUUID()}@example.invalid`;
    await manager
      .post('/api/invitations', { email, displayName: 'Synthetic recipient' })
      .expect(201, { status: 'invitation-processed' });
    const pending = (
      await admin.query(
        `SELECT mail.encrypted_token, token.id, token.token_hash FROM invitation_mail mail JOIN action_token token ON token.id = mail.token_id JOIN user_account account ON account.id = token.user_id WHERE account.email_canonical = $1`,
        [email],
      )
    ).rows[0];
    expect(pending.encrypted_token).toBeTruthy();
    if (!deliver) return { email, token: '', tokenId: pending.id, manager };
    await mail.dispatch();
    const search = await fetch(
      `http://127.0.0.1:58025/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`,
    ).then((response) => response.json());
    expect(search.messages).toHaveLength(1);
    const message = await fetch(
      `http://127.0.0.1:58025/api/v1/message/${search.messages[0].ID}`,
    ).then((response) => response.json());
    const token = /#token=([A-Za-z0-9_-]{43})/.exec(message.Text)?.[1];
    expect(token).toBeTruthy();
    expect(pending.token_hash).toBe(tokenDigest(token!));
    expect(pending.encrypted_token).not.toContain(token!);
    const delivered = (
      await admin.query(
        'SELECT encrypted_token, outcome FROM invitation_mail WHERE token_id = $1',
        [pending.id],
      )
    ).rows[0];
    expect(delivered).toEqual({ encrypted_token: null, outcome: 'delivered' });
    return { email, token: token!, tokenId: pending.id, manager };
  }

  it('admits only the seeded narrow operator and rotates its anonymous session', async () => {
    const actor = request.agent(runtime.application.getHttpServer());
    const initial = await actor.get('/api/local-probe/csrf').expect(200);
    await actor
      .post('/api/invitations/operator')
      .set('origin', 'http://127.0.0.1:3000')
      .set('x-csrf-token', initial.body.csrfToken)
      .send({
        credential: readFileSync(
          resolve(__dirname, '../../../../.local/operator-credential'),
          'utf8',
        ).trim(),
      })
      .expect(201, { status: 'operator-ready' });
    await actor
      .post('/api/invitations')
      .set('origin', 'http://127.0.0.1:3000')
      .set('x-csrf-token', initial.body.csrfToken)
      .send({
        email: 'denied@example.invalid',
        displayName: 'Synthetic denied',
      })
      .expect(403);
  });

  it('delivers an invitation, sets one Argon2id password, and grants no learning access or invitation authority', async () => {
    const fixture = await invite();
    const recipient = await actor();
    await recipient
      .post('/api/activation', { token: fixture.token, password })
      .expect(201, { status: 'mfa-required', authenticated: false });
    const account = (
      await admin.query(
        'SELECT status, password_hash, auth_version FROM user_account WHERE email_canonical = $1',
        [fixture.email],
      )
    ).rows[0];
    expect(await verify(account.password_hash, password)).toBe(true);
    expect(account.password_hash).toMatch(/^\$argon2id\$v=19\$/);
    expect(account.password_hash.split('$')[3].split(',').sort()).toEqual([
      'm=65536',
      'p=1',
      't=3',
    ]);
    expect(account.status).toBe('INVITED');
    expect(account.auth_version).toBe(1);
    const pendingActor = await actor(recipient.browser);
    await pendingActor
      .post('/api/invitations', {
        email: 'outsider@example.invalid',
        displayName: 'Synthetic denied',
      })
      .expect(403);
    await request(runtime.application.getHttpServer())
      .get('/api/grades')
      .expect(404);
    const replay = await pendingActor
      .post('/api/activation', { token: fixture.token, password })
      .expect(400);
    expect(replay.body).toEqual({ status: 'request-rejected' });
    const audit = await admin.query(
      'SELECT outcome FROM audit_event WHERE target_id = (SELECT id FROM user_account WHERE email_canonical = $1) AND action = $2',
      [fixture.email, 'account.activate'],
    );
    expect(
      audit.rows.filter((row) => row.outcome === 'mfa-required'),
    ).toHaveLength(1);
    const session = await admin.query(
      "SELECT sess::jsonb -> 'mfaPending' AS pending FROM session WHERE sess::jsonb -> 'mfaPending' ->> 'userId' = (SELECT id::text FROM user_account WHERE email_canonical = $1)",
      [fixture.email],
    );
    expect(session.rows).toHaveLength(1);
    expect(session.rows[0].pending).toMatchObject({
      purpose: 'MFA_ENROLLMENT',
      authVersion: 1,
    });
  });

  it('allows exactly one concurrent token consumption', async () => {
    const fixture = await invite();
    const first = await actor();
    const second = await actor();
    const outcomes = await Promise.all([
      first.post('/api/activation', { token: fixture.token, password }),
      second.post('/api/activation', { token: fixture.token, password }),
    ]);
    expect(outcomes.map((response) => response.status).sort()).toEqual([
      201, 400,
    ]);
    expect(
      (
        await admin.query(
          'SELECT auth_version FROM user_account WHERE email_canonical = $1',
          [fixture.email],
        )
      ).rows[0].auth_version,
    ).toBe(1);
  });

  it.each([
    'expired',
    'wrong-purpose',
    'unknown',
    'compromised',
    'short',
    'oversized',
    'context',
  ])(
    'rejects %s with the same generic response and no password mutation',
    async (scenario) => {
      const fixture = await invite();
      if (scenario === 'expired')
        await admin.query(
          "UPDATE action_token SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE id = $1",
          [fixture.tokenId],
        );
      if (scenario === 'wrong-purpose')
        await admin.query(
          "UPDATE action_token SET purpose = 'PASSWORD_RESET' WHERE id = $1",
          [fixture.tokenId],
        );
      const recipient = await actor();
      const supplied =
        scenario === 'compromised'
          ? 'password123456789'
          : scenario === 'short'
            ? 'short'
            : scenario === 'oversized'
              ? 'a'.repeat(513)
              : scenario === 'context'
                ? 'my-aegis-password-123456'
                : password;
      await recipient
        .post('/api/activation', {
          token:
            scenario === 'unknown'
              ? randomBytes(32).toString('base64url')
              : fixture.token,
          password: supplied,
        })
        .expect(400, { status: 'request-rejected' });
      expect(
        (
          await admin.query(
            'SELECT password_hash FROM user_account WHERE email_canonical = $1',
            [fixture.email],
          )
        ).rows[0].password_hash,
      ).toBeNull();
    },
  );

  it('rolls activation back when mandatory audit fails, then permits a clean retry', async () => {
    const fixture = await invite();
    const recipient = await actor();
    await admin.query('REVOKE INSERT ON audit_event FROM aegis_api');
    try {
      await recipient
        .post('/api/activation', { token: fixture.token, password })
        .expect(500, { status: 'unavailable' });
      expect(
        (
          await admin.query(
            'SELECT consumed_at FROM action_token WHERE id = $1',
            [fixture.tokenId],
          )
        ).rows[0].consumed_at,
      ).toBeNull();
      expect(
        (
          await admin.query(
            'SELECT password_hash FROM user_account WHERE email_canonical = $1',
            [fixture.email],
          )
        ).rows[0].password_hash,
      ).toBeNull();
    } finally {
      await admin.query('GRANT INSERT ON audit_event TO aegis_api');
    }
    await recipient
      .post('/api/activation', { token: fixture.token, password })
      .expect(201);
  });

  it('rolls invitation back when mail persistence or audit is unavailable', async () => {
    const manager = await operator();
    for (const table of ['invitation_mail', 'audit_event']) {
      const email = `rollback-${randomUUID()}@example.invalid`;
      await admin.query(`REVOKE INSERT ON ${table} FROM aegis_api`);
      try {
        await manager
          .post('/api/invitations', {
            email,
            displayName: 'Synthetic rollback',
          })
          .expect(500);
        expect(
          (
            await admin.query(
              'SELECT count(*)::int AS count FROM user_account WHERE email_canonical = $1',
              [email],
            )
          ).rows[0].count,
        ).toBe(0);
      } finally {
        await admin.query(`GRANT INSERT ON ${table} TO aegis_api`);
      }
    }
  });

  it('keeps operator lockout across application restart and checks live revocation', async () => {
    const manager = await operator();
    await admin.query('UPDATE invitation_operator SET enabled = false');
    try {
      await manager
        .post('/api/invitations', {
          email: 'revoked@example.invalid',
          displayName: 'Synthetic revoked',
        })
        .expect(403);
    } finally {
      await admin.query('UPDATE invitation_operator SET enabled = true');
    }
    const stranger = await actor();
    for (let attempt = 0; attempt < 10; attempt++)
      await stranger
        .post('/api/invitations/operator', { credential: '0'.repeat(64) })
        .expect(403);
    await runtime.close();
    runtime = await createApplication();
    const restarted = await actor();
    await restarted
      .post('/api/invitations/operator', {
        credential: readFileSync(
          resolve(__dirname, '../../../../.local/operator-credential'),
          'utf8',
        ).trim(),
      })
      .expect(403);
  });

  it('deduplicates concurrent invitations without revealing whether the account exists', async () => {
    const manager = await operator();
    const body = {
      email: `duplicate-${randomUUID()}@example.invalid`,
      displayName: 'Synthetic duplicate',
    };
    const responses = await Promise.all([
      manager.post('/api/invitations', body),
      manager.post('/api/invitations', body),
    ]);
    expect(responses.map((response) => response.body)).toEqual([
      { status: 'invitation-processed' },
      { status: 'invitation-processed' },
    ]);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM user_account WHERE email_canonical = $1',
          [body.email],
        )
      ).rows[0].count,
    ).toBe(1);
  });

  it('erases expired undelivered mail without sending a bearer link', async () => {
    const fixture = await invite(false);
    await admin.query(
      "UPDATE action_token SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE id = $1",
      [fixture.tokenId],
    );
    await mail.dispatch();
    const persisted = (
      await admin.query(
        'SELECT encrypted_token, outcome, attempts FROM invitation_mail WHERE token_id = $1',
        [fixture.tokenId],
      )
    ).rows[0];
    expect(persisted).toEqual({
      encrypted_token: null,
      outcome: 'expired',
      attempts: 0,
    });
    const search = await fetch(
      `http://127.0.0.1:58025/api/v1/search?query=${encodeURIComponent(`to:${fixture.email}`)}`,
    ).then((response) => response.json());
    expect(search.messages).toHaveLength(0);
  });

  it('fails closed on identity-bound ciphertext tampering, retries durably, and cleans up at expiry', async () => {
    const first = await invite(false);
    const second = await invite(false);
    await admin.query(
      'UPDATE invitation_mail SET encrypted_token = (SELECT encrypted_token FROM invitation_mail WHERE token_id = $1) WHERE token_id = $2',
      [first.tokenId, second.tokenId],
    );
    await mail.dispatch();
    expect(
      (
        await admin.query(
          'SELECT encrypted_token IS NOT NULL AS retained, attempts, finished_at FROM invitation_mail WHERE token_id = $1',
          [second.tokenId],
        )
      ).rows[0],
    ).toEqual({ retained: true, attempts: 1, finished_at: null });
    await admin.query(
      "UPDATE action_token SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE id = $1",
      [second.tokenId],
    );
    await mail.dispatch();
    expect(
      (
        await admin.query(
          'SELECT encrypted_token, outcome FROM invitation_mail WHERE token_id = $1',
          [second.tokenId],
        )
      ).rows[0],
    ).toEqual({ encrypted_token: null, outcome: 'expired' });
  });

  it('reconciles a delivered message whose database acknowledgement rolled back, without claiming exactly-once mail', async () => {
    const fixture = await invite(false);
    await admin.query('REVOKE UPDATE ON invitation_mail FROM aegis_worker');
    await admin.query(
      'GRANT UPDATE (attempts) ON invitation_mail TO aegis_worker',
    );
    try {
      await expect(mail.dispatch()).rejects.toThrow(
        'Local mail dispatch failed',
      );
    } finally {
      await admin.query(
        'REVOKE UPDATE (attempts) ON invitation_mail FROM aegis_worker',
      );
      await admin.query('GRANT UPDATE ON invitation_mail TO aegis_worker');
    }
    expect(
      (
        await admin.query(
          'SELECT encrypted_token IS NOT NULL AS retained FROM invitation_mail WHERE token_id = $1',
          [fixture.tokenId],
        )
      ).rows[0].retained,
    ).toBe(true);
    await mail.dispatch();
    expect(
      (
        await admin.query(
          'SELECT encrypted_token, outcome FROM invitation_mail WHERE token_id = $1',
          [fixture.tokenId],
        )
      ).rows[0],
    ).toEqual({ encrypted_token: null, outcome: 'delivered' });
    const search = await fetch(
      `http://127.0.0.1:58025/api/v1/search?query=${encodeURIComponent(`to:${fixture.email}`)}`,
    ).then((response) => response.json());
    expect(search.messages).toHaveLength(2);
  });

  it('audits ineligible-account and persistent activation-throttle denials without consuming the token', async () => {
    const fixture = await invite();
    const recipient = await actor();
    await admin.query(
      "UPDATE user_account SET status = 'SUSPENDED' WHERE email_canonical = $1",
      [fixture.email],
    );
    const before = Number(
      (
        await admin.query(
          "SELECT count(*) FROM audit_event WHERE action = 'account.activate' AND outcome = 'denied'",
        )
      ).rows[0].count,
    );
    await recipient
      .post('/api/activation', { token: fixture.token, password })
      .expect(400, { status: 'request-rejected' });
    expect(
      (
        await admin.query(
          'SELECT consumed_at FROM action_token WHERE id = $1',
          [fixture.tokenId],
        )
      ).rows[0].consumed_at,
    ).toBeNull();
    await admin.query('UPDATE identity_attempt SET attempts = 1000');
    await recipient
      .post('/api/activation', { token: fixture.token, password })
      .expect(400, { status: 'request-rejected' });
    const after = Number(
      (
        await admin.query(
          "SELECT count(*) FROM audit_event WHERE action = 'account.activate' AND outcome = 'denied'",
        )
      ).rows[0].count,
    );
    expect(after - before).toBe(2);
  });
});
