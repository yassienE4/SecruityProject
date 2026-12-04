import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { generateSync } from 'otplib';
import { createApplication } from '../../src/create-app';
import { readEnvironment } from '../../src/environment';
import { tokenDigest } from '../../src/invitation-crypto';
import { decryptSeed } from '../../src/mfa-crypto';

describe('mandatory MFA through Nest and real PostgreSQL', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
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
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM identity_attempt');
  });
  afterAll(async () => {
    await runtime?.close();
    await admin?.end();
  });

  function actor() {
    const browser = request.agent(runtime.application.getHttpServer());
    return {
      browser,
      async post(path: string, body: object) {
        const csrf = (await browser.get('/api/local-probe/csrf')).body
          .csrfToken;
        return browser
          .post(path)
          .set('origin', 'http://127.0.0.1:3000')
          .set('x-csrf-token', csrf)
          .send(body);
      },
    };
  }
  type Actor = ReturnType<typeof actor>;
  function responseCookie(response: request.Response) {
    const cookie = response.headers['set-cookie']?.[0]?.split(';')[0];
    if (!cookie) throw new Error('Expected a rotated session cookie');
    return cookie;
  }
  async function activated(recipient = actor()) {
    const userId = randomUUID();
    const personId = randomUUID();
    const email = `mfa-${randomUUID()}@example.invalid`;
    const token = randomBytes(32).toString('base64url');
    await admin.query('INSERT INTO person (id, display_name) VALUES ($1, $2)', [
      personId,
      'Synthetic MFA learner',
    ]);
    await admin.query(
      'INSERT INTO user_account (id, person_id, email_canonical) VALUES ($1, $2, $3)',
      [userId, personId, email],
    );
    await admin.query(
      "INSERT INTO action_token (id, user_id, purpose, token_hash, expires_at) VALUES ($1, $2, 'INVITATION', $3, now() + interval '10 minutes')",
      [randomUUID(), userId, tokenDigest(token)],
    );
    expect(
      (await recipient.post('/api/activation', { token, password })).status,
    ).toBe(201);
    return { userId, email, recipient };
  }
  function code(secret: string, offset = 0) {
    return generateSync({
      secret,
      epoch: (Math.floor(Date.now() / 30000) + offset) * 30,
    });
  }
  async function factor(recipient: Actor, value: string, method = 'totp') {
    return recipient.post('/api/auth/factor', { code: value, method });
  }
  async function login(email: string) {
    const recipient = actor();
    expect(
      (await recipient.post('/api/auth/password', { email, password })).status,
    ).toBe(201);
    return recipient;
  }
  async function enrolled() {
    const fixture = await activated();
    const enrollment = await fixture.recipient.post('/api/auth/enrollment', {});
    expect(enrollment.status).toBe(201);
    const secret: string = enrollment.body.secret;
    const result = await factor(fixture.recipient, code(secret, -1));
    expect(result.status).toBe(201);
    expect(result.body.recoveryCodes).toHaveLength(10);
    return {
      ...fixture,
      secret,
      recoveryCodes: result.body.recoveryCodes as string[],
      cookie: responseCookie(result),
    };
  }
  async function state(recipient: Actor, status: string) {
    expect((await recipient.browser.get('/api/auth/session')).body).toEqual({
      status,
    });
  }
  async function persisted(userId: string) {
    return (
      await admin.query(
        'SELECT account.status, factor.* FROM user_account account LEFT JOIN totp_factor factor ON factor.user_id = account.id WHERE account.id = $1',
        [userId],
      )
    ).rows[0];
  }

  it('separates idle activity, absolute lifetime and sensitive freshness in real persisted sessions', async () => {
    const fixture = await enrolled();
    const policy = await fixture.recipient.browser
      .get('/api/auth/session-policy')
      .expect(200);
    expect(policy.body.status).toBe('authenticated');
    expect(policy.body.fresh).toBe(true);
    expect(policy.body.absoluteExpiresAt - policy.body.freshUntil).toBe(
      28_500_000,
    );
    expect(
      (await fixture.recipient.post('/api/auth/freshness', {})).status,
    ).toBe(201);
    await admin.query(
      "UPDATE mfa_challenge SET consumed_at = clock_timestamp() - interval '6 minutes', last_activity_at = clock_timestamp() - interval '2 minutes' WHERE user_id = $1 AND consumed_at IS NOT NULL",
      [fixture.userId],
    );
    const stale = await fixture.recipient.browser
      .get('/api/auth/session-policy')
      .expect(200);
    expect(stale.body.fresh).toBe(false);
    const repeated = await fixture.recipient.browser
      .get('/api/auth/session-policy')
      .expect(200);
    expect(repeated.body.idleExpiresAt).toBe(stale.body.idleExpiresAt);
    expect(
      (await fixture.recipient.post('/api/auth/freshness', {})).body,
    ).toEqual({ status: 'reauthentication-required' });
    await fixture.recipient.browser.get('/api/learning').expect(200);
    const active = await fixture.recipient.browser
      .get('/api/auth/session-policy')
      .expect(200);
    expect(active.body.idleExpiresAt).toBeGreaterThan(stale.body.idleExpiresAt);
    expect(active.body.absoluteExpiresAt).toBe(stale.body.absoluteExpiresAt);
    expect(active.body.freshUntil).toBe(stale.body.freshUntil);
  });

  it.each(['idle', 'absolute'])(
    'expires %s sessions without revival through polling, activity or replay',
    async (kind) => {
      const fixture = await enrolled();
      if (kind === 'idle')
        await admin.query(
          "UPDATE mfa_challenge SET consumed_at = clock_timestamp() - interval '16 minutes', last_activity_at = clock_timestamp() - interval '15 minutes' WHERE user_id = $1 AND consumed_at IS NOT NULL",
          [fixture.userId],
        );
      else
        await admin.query(
          "UPDATE mfa_challenge SET consumed_at = clock_timestamp() - interval '8 hours', last_activity_at = clock_timestamp() WHERE user_id = $1 AND consumed_at IS NOT NULL",
          [fixture.userId],
        );
      expect(
        (await fixture.recipient.browser.get('/api/auth/session-policy')).body,
      ).toEqual({ status: 'expired' });
      await fixture.recipient.browser.get('/api/learning').expect(403);
      await state(fixture.recipient, 'anonymous');
      expect(
        (await fixture.recipient.browser.get('/api/auth/session-policy')).body
          .status,
      ).toBe('expired');
      expect(
        (
          await admin.query(
            'SELECT revoked_at FROM mfa_challenge WHERE user_id = $1 AND consumed_at IS NOT NULL',
            [fixture.userId],
          )
        ).rows[0].revoked_at,
      ).not.toBeNull();
      await request(runtime.application.getHttpServer())
        .get('/api/learning')
        .set('cookie', fixture.cookie)
        .expect(403);
    },
  );

  it('binds CSRF to sessions and protects all public authentication mutations without GET exceptions', async () => {
    const first = actor();
    const second = actor();
    const token = (await first.browser.get('/api/auth/csrf')).body.csrfToken;
    await second.browser.get('/api/auth/csrf');
    for (const path of [
      '/api/auth/password',
      '/api/auth/enrollment',
      '/api/auth/factor',
      '/api/auth/logout',
      '/api/auth/freshness',
      '/api/activation',
    ]) {
      await second.browser
        .post(path)
        .set('origin', 'http://127.0.0.1:3000')
        .set('x-csrf-token', token)
        .send({})
        .expect(403);
      await first.browser
        .post(path)
        .set('x-csrf-token', token)
        .send({})
        .expect(403);
      await first.browser
        .post(path)
        .set('origin', 'null')
        .set('x-csrf-token', token)
        .send({})
        .expect(403);
      await first.browser.get(path).expect(404);
    }
  });

  it.each(['password', 'activation', 'operator'])(
    'revokes the prior grant durably across a %s identity transition',
    async (transition) => {
      const fixture = await enrolled();
      const previous = (
        await admin.query(
          "SELECT sid, sess, expire FROM session WHERE sess::jsonb #>> '{authenticatedMfa,userId}' = $1",
          [fixture.userId],
        )
      ).rows[0];
      if (transition === 'activation') await activated(fixture.recipient);
      else if (transition === 'operator') {
        const credential = (await import('node:fs'))
          .readFileSync(
            (await import('node:path')).resolve(
              __dirname,
              '../../../../.local/operator-credential',
            ),
            'utf8',
          )
          .trim();
        expect(
          (
            await fixture.recipient.post('/api/invitations/operator', {
              credential,
            })
          ).status,
        ).toBe(201);
      } else
        expect(
          (
            await fixture.recipient.post('/api/auth/password', {
              email: fixture.email,
              password,
            })
          ).status,
        ).toBe(201);
      await admin.query(
        'INSERT INTO session (sid, sess, expire) VALUES ($1, $2, $3) ON CONFLICT (sid) DO UPDATE SET sess = EXCLUDED.sess, expire = EXCLUDED.expire',
        [previous.sid, previous.sess, previous.expire],
      );
      await request(runtime.application.getHttpServer())
        .get('/api/learning')
        .set('cookie', fixture.cookie)
        .expect(403);
    },
  );

  it('fails closed and rolls back expiration and freshness decisions when mandatory audit fails', async () => {
    const fixture = await enrolled();
    await admin.query('REVOKE INSERT ON audit_event FROM aegis_api');
    try {
      expect(
        (await fixture.recipient.post('/api/auth/freshness', {})).status,
      ).toBe(500);
      await admin.query(
        "UPDATE mfa_challenge SET consumed_at = clock_timestamp() - interval '16 minutes', last_activity_at = clock_timestamp() - interval '15 minutes' WHERE user_id = $1 AND consumed_at IS NOT NULL",
        [fixture.userId],
      );
      await fixture.recipient.browser.get('/api/learning').expect(500);
      expect(
        (
          await admin.query(
            'SELECT revoked_at FROM mfa_challenge WHERE user_id = $1 AND consumed_at IS NOT NULL',
            [fixture.userId],
          )
        ).rows[0].revoked_at,
      ).toBeNull();
      await fixture.recipient.browser.post('/api/auth/logout').expect(500);
    } finally {
      await admin.query('GRANT INSERT ON audit_event TO aegis_api');
    }
    await fixture.recipient.browser.get('/api/learning').expect(403);
  });

  it('keeps anonymous/password-only actors out and enrolls once with encrypted seeds and hashed recovery material', async () => {
    const anonymous = actor();
    await anonymous.browser.get('/api/learning').expect(403);
    expect((await anonymous.post('/api/auth/enrollment', {})).status).toBe(403);
    const fixture = await activated();
    await state(fixture.recipient, 'mfa-enrollment');
    await fixture.recipient.browser.get('/api/learning').expect(403);
    const enrollment = await fixture.recipient.post('/api/auth/enrollment', {});
    expect(enrollment.status).toBe(201);
    const secret: string = enrollment.body.secret;
    const stored = await persisted(fixture.userId);
    expect(stored.status).toBe('INVITED');
    expect(stored.verified_at).toBeNull();
    expect(stored.encrypted_seed.includes(secret)).toBe(false);
    expect(
      decryptSeed(fixture.userId, stored.encrypted_seed, stored.key_version) ===
        secret,
    ).toBe(true);
    expect(
      (await fixture.recipient.post('/api/auth/enrollment', {})).body.secret ===
        secret,
    ).toBe(true);
    expect(
      (
        await factor(
          fixture.recipient,
          randomBytes(16).toString('hex'),
          'recovery',
        )
      ).status,
    ).toBe(403);
    const response = await factor(fixture.recipient, code(secret, -1));
    expect(response.status).toBe(201);
    expect(response.headers['cache-control']).toBe('private, no-store');
    const codes: string[] = response.body.recoveryCodes;
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    expect(codes.every((value) => /^[a-f0-9]{32}$/.test(value))).toBe(true);
    const hashes = (
      await admin.query(
        'SELECT code_hash FROM recovery_code WHERE user_id = $1',
        [fixture.userId],
      )
    ).rows;
    expect(
      codes.every((value) =>
        hashes.some(
          (row) =>
            row.code_hash ===
            tokenDigest(`recovery:${fixture.userId}:${value}`),
        ),
      ),
    ).toBe(true);
    await state(fixture.recipient, 'authenticated');
    await fixture.recipient.browser
      .get('/api/learning')
      .expect(200, { status: 'available' });
    await anonymous.browser.get('/api/learning').expect(403);
    expect(
      (await fixture.recipient.post('/api/auth/enrollment', {})).status,
    ).toBe(403);
    expect((await persisted(fixture.userId)).status).toBe('ACTIVE');
    const sessions = JSON.stringify(
      (await admin.query('SELECT sess FROM session')).rows,
    );
    const audit = JSON.stringify(
      (await admin.query('SELECT * FROM audit_event')).rows,
    );
    expect(
      [password, secret, ...codes].some(
        (value) => sessions.includes(value) || audit.includes(value),
      ),
    ).toBe(false);
  });

  it('requires password and fresh MFA for subsequent sign-in, rotating session identifiers and CSRF tokens', async () => {
    const fixture = await enrolled();
    const recipient = actor();
    const before = await recipient.browser.get('/api/local-probe/csrf');
    const passwordResult = await recipient.browser
      .post('/api/auth/password')
      .set('origin', 'http://127.0.0.1:3000')
      .set('x-csrf-token', before.body.csrfToken)
      .send({ email: fixture.email.toUpperCase(), password });
    expect(passwordResult.status).toBe(201);
    expect(responseCookie(passwordResult) !== responseCookie(before)).toBe(
      true,
    );
    await state(recipient, 'mfa-challenge');
    await recipient.browser.get('/api/learning').expect(403);
    await recipient.browser
      .post('/api/auth/factor')
      .set('origin', 'http://127.0.0.1:3000')
      .set('x-csrf-token', before.body.csrfToken)
      .send({ code: code(fixture.secret), method: 'totp' })
      .expect(403);
    const pending = await recipient.browser.get('/api/local-probe/csrf');
    const response = await factor(recipient, code(fixture.secret));
    expect(response.status).toBe(201);
    expect(response.body).toEqual({ status: 'authenticated' });
    expect(responseCookie(response) !== responseCookie(passwordResult)).toBe(
      true,
    );
    await recipient.browser
      .post('/api/auth/logout')
      .set('origin', 'http://127.0.0.1:3000')
      .set('x-csrf-token', pending.body.csrfToken)
      .send({})
      .expect(403);
    await recipient.browser.get('/api/learning').expect(200);
  });

  it('accepts only adjacent clock steps and rejects stale, malformed and already-used TOTP codes', async () => {
    const fixture = await enrolled();
    const recipient = await login(fixture.email);
    for (const value of [
      code(fixture.secret, -3),
      code(fixture.secret, 3),
      'bad',
      '1234567',
    ])
      expect((await factor(recipient, value)).status).toBe(403);
    // Pin the accepted value instead of regenerating it below: `code()` follows
    // the wall clock, so a later call can land in the next 30-second step and
    // produce a *fresh* valid code. The replay check must reuse this exact
    // string, which is what "already-used" means.
    const used = code(fixture.secret, 1);
    expect((await factor(recipient, used)).status).toBe(201);
    const replay = await login(fixture.email);
    expect((await factor(replay, code(fixture.secret))).status).toBe(403);
    expect((await factor(replay, used)).status).toBe(403);
    await replay.browser.get('/api/learning').expect(403);
  });

  it('atomically admits at most one concurrent TOTP verification across distinct sessions', async () => {
    const fixture = await enrolled();
    const first = await login(fixture.email);
    const second = await login(fixture.email);
    const value = code(fixture.secret);
    const responses = await Promise.all([
      factor(first, value),
      factor(second, value),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      201, 403,
    ]);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM mfa_challenge WHERE user_id = $1 AND consumed_at IS NOT NULL',
          [fixture.userId],
        )
      ).rows[0].count,
    ).toBe(2);
  });

  it('atomically consumes recovery codes across sessions and disallows different-code replay of one challenge', async () => {
    const fixture = await enrolled();
    const first = await login(fixture.email);
    const second = await login(fixture.email);
    const responses = await Promise.all([
      factor(first, fixture.recoveryCodes[0]!, 'recovery'),
      factor(second, fixture.recoveryCodes[0]!, 'recovery'),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      201, 403,
    ]);
    const third = await login(fixture.email);
    const csrf = (await third.browser.get('/api/local-probe/csrf')).body
      .csrfToken;
    const submit = (value: string) =>
      third.browser
        .post('/api/auth/factor')
        .set('origin', 'http://127.0.0.1:3000')
        .set('x-csrf-token', csrf)
        .send({ code: value, method: 'recovery' });
    const sameChallenge = await Promise.all([
      submit(fixture.recoveryCodes[1]!),
      submit(fixture.recoveryCodes[2]!),
    ]);
    expect(sameChallenge.map((response) => response.status).sort()).toEqual([
      201, 403,
    ]);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM recovery_code WHERE user_id = $1 AND consumed_at IS NOT NULL',
          [fixture.userId],
        )
      ).rows[0].count,
    ).toBe(2);
  });

  it.each(['SUSPENDED', 'RECOVERY_HOLD', 'CLOSED'])(
    'denies %s at password, pending factor, recovery and ordinary resource boundaries',
    async (status) => {
      const fixture = await enrolled();
      const pending = await login(fixture.email);
      await admin.query(
        'UPDATE user_account SET status = $2::"AccountStatus" WHERE id = $1',
        [fixture.userId, status],
      );
      expect(
        (
          await pending.post('/api/auth/password', {
            email: fixture.email,
            password,
          })
        ).status,
      ).toBe(403);
      expect(
        (await factor(pending, fixture.recoveryCodes[0]!, 'recovery')).status,
      ).toBe(403);
      expect((await factor(pending, code(fixture.secret))).status).toBe(403);
      await fixture.recipient.browser.get('/api/learning').expect(403);
      await state(pending, 'anonymous');
      expect(
        (
          await admin.query(
            'SELECT count(*)::int AS count FROM recovery_code WHERE user_id = $1 AND consumed_at IS NOT NULL',
            [fixture.userId],
          )
        ).rows[0].count,
      ).toBe(0);
    },
  );

  it('rejects account-version changes, disabled accounts, expired challenges and expired authenticated grants', async () => {
    const fixture = await enrolled();
    const pending = await login(fixture.email);
    await admin.query(
      'UPDATE user_account SET auth_version = auth_version + 1 WHERE id = $1',
      [fixture.userId],
    );
    expect(
      (await factor(pending, fixture.recoveryCodes[0]!, 'recovery')).status,
    ).toBe(403);
    await fixture.recipient.browser.get('/api/learning').expect(403);
    const expired = await login(fixture.email);
    await admin.query(
      "UPDATE mfa_challenge SET expires_at = now() - interval '1 second' WHERE user_id = $1 AND consumed_at IS NULL",
      [fixture.userId],
    );
    expect(
      (await factor(expired, fixture.recoveryCodes[0]!, 'recovery')).status,
    ).toBe(403);
    const disabled = await login(fixture.email);
    await admin.query(
      'UPDATE user_account SET disabled_at = now() WHERE id = $1',
      [fixture.userId],
    );
    expect(
      (await factor(disabled, fixture.recoveryCodes[0]!, 'recovery')).status,
    ).toBe(403);
    await admin.query(
      'UPDATE user_account SET disabled_at = NULL WHERE id = $1',
      [fixture.userId],
    );
    const signedIn = await login(fixture.email);
    expect(
      (await factor(signedIn, fixture.recoveryCodes[0]!, 'recovery')).status,
    ).toBe(201);
    await admin.query(
      "UPDATE mfa_challenge SET consumed_at = now() - interval '1 hour', authenticated_until = now() - interval '1 second' WHERE user_id = $1 AND consumed_at IS NOT NULL",
      [fixture.userId],
    );
    await signedIn.browser.get('/api/learning').expect(403);
  });

  it('persists account throttles across process restart, slows guessing and never locks the owner out', async () => {
    const fixture = await activated();
    const recipient = actor();
    const absent = await recipient.post('/api/auth/password', {
      email: `absent-${randomUUID()}@example.invalid`,
      password,
    });
    expect(absent.status).toBe(403);
    for (let attempt = 0; attempt < 10; attempt++) {
      const wrong = await recipient.post('/api/auth/password', {
        email: fixture.email,
        password: 'incorrect synthetic phrase',
      });
      expect(wrong.status).toBe(403);
      expect(wrong.body).toEqual(absent.body);
    }
    await runtime.close();
    runtime = await createApplication();
    const restarted = actor();
    const started = Date.now();
    // The exhausted account budget is still remembered after a restart and costs
    // time, but the correct password is accepted: refusing it let any stranger
    // lock a known account out (#44, F14). MFA is still owed.
    expect(
      (
        await restarted.post('/api/auth/password', {
          email: fixture.email,
          password,
        })
      ).status,
    ).toBe(201);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
    expect(
      (
        await admin.query(
          'SELECT attempts FROM identity_attempt WHERE bucket = $1',
          [tokenDigest(`password-account:${fixture.email}`)],
        )
      ).rows[0].attempts,
    ).toBe(11);
    await restarted.browser.get('/api/learning').expect(403);
  });

  it('persists bounded factor attempts without consuming valid material after the limit', async () => {
    const fixture = await enrolled();
    const pending = await login(fixture.email);
    await admin.query(
      "INSERT INTO identity_attempt (bucket, attempts, expires_at) VALUES ($1, 10, now() + interval '15 minutes') ON CONFLICT (bucket) DO UPDATE SET attempts = 10",
      [tokenDigest(`factor-account:${fixture.userId}`)],
    );
    expect(
      (await factor(pending, fixture.recoveryCodes[0]!, 'recovery')).status,
    ).toBe(403);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM recovery_code WHERE user_id = $1 AND consumed_at IS NOT NULL',
          [fixture.userId],
        )
      ).rows[0].count,
    ).toBe(0);
  });

  /** The source bucket of `action` for the loopback peer the tests run from. */
  async function exhaustSource(action: string) {
    const buckets = ['127.0.0.1', '::1'].map((peer) =>
      tokenDigest(`${action}:${peer}`),
    );
    await admin.query(
      "INSERT INTO identity_attempt (bucket, attempts, expires_at) SELECT unnest($1::text[]), 1000, now() + interval '15 minutes' ON CONFLICT (bucket) DO UPDATE SET attempts = 1000",
      [buckets],
    );
  }
  async function auditCount(action: string, outcome: string) {
    return (
      await admin.query(
        'SELECT count(*)::int AS count FROM audit_event WHERE action = $1 AND outcome = $2',
        [action, outcome],
      )
    ).rows[0].count as number;
  }

  // AUTH-01 (Shannon 2026-11-28): a hard per-source refusal let anybody behind
  // a shared address lock every other user of it out with 30 cheap requests.
  it('slows but never refuses a correct password or factor from an exhausted source', async () => {
    const fixture = await enrolled();
    await exhaustSource('password-address');
    await exhaustSource('factor-address');
    const throttled = await auditCount('auth.password.throttled', 'delayed');
    const started = Date.now();
    const pending = await login(fixture.email);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
    expect(await auditCount('auth.password.throttled', 'delayed')).toBe(
      throttled + 1,
    );
    expect((await factor(pending, code(fixture.secret))).status).toBe(201);
    await state(pending, 'authenticated');
  });

  it('slows but never refuses a valid activation or enrollment from an exhausted source', async () => {
    await exhaustSource('activation');
    await exhaustSource('enrollment-address');
    const fixture = await activated();
    expect(
      (await fixture.recipient.post('/api/auth/enrollment', {})).status,
    ).toBe(201);
  });

  it('hard-refuses a correct password after 30 failures for the same source and account', async () => {
    const fixture = await activated();
    for (let attempt = 0; attempt < 30; attempt++)
      await actor().post('/api/auth/password', {
        email: fixture.email,
        password: 'incorrect synthetic phrase',
      });
    const refused = await actor().post('/api/auth/password', {
      email: fixture.email,
      password,
    });
    expect(refused.status).toBe(403);
    // Another account from the same source is unaffected.
    const other = await activated();
    expect(
      (
        await actor().post('/api/auth/password', {
          email: other.email,
          password,
        })
      ).status,
    ).toBe(201);
  }, 60000);

  it('binds enrollment to its challenge and fails closed if ciphertext is copied from another identity', async () => {
    const first = await activated();
    const initial = await first.recipient.post('/api/auth/enrollment', {});
    const replacement = await login(first.email);
    const replacementSetup = await replacement.post('/api/auth/enrollment', {});
    expect(initial.body.secret !== replacementSetup.body.secret).toBe(true);
    expect(
      (await factor(first.recipient, code(initial.body.secret))).status,
    ).toBe(403);
    const second = await activated();
    const secondSetup = await second.recipient.post('/api/auth/enrollment', {});
    await admin.query(
      'UPDATE totp_factor SET encrypted_seed = (SELECT encrypted_seed FROM totp_factor WHERE user_id = $1) WHERE user_id = $2',
      [first.userId, second.userId],
    );
    expect(
      (await factor(second.recipient, code(secondSetup.body.secret))).status,
    ).toBe(500);
    const stored = await persisted(second.userId);
    expect(stored.status).toBe('INVITED');
    expect(stored.verified_at).toBeNull();
    await second.recipient.browser.get('/api/learning').expect(403);
  });

  it('requires origin and synchronizer CSRF for every authentication mutation', async () => {
    const fixture = await activated();
    const csrf = (await fixture.recipient.browser.get('/api/local-probe/csrf'))
      .body.csrfToken;
    for (const path of [
      '/api/auth/password',
      '/api/auth/enrollment',
      '/api/auth/factor',
      '/api/auth/logout',
    ]) {
      await fixture.recipient.browser
        .post(path)
        .set('origin', 'http://127.0.0.1:3000')
        .send({})
        .expect(403);
      await fixture.recipient.browser
        .post(path)
        .set('origin', 'https://attacker.invalid')
        .set('x-csrf-token', csrf)
        .send({})
        .expect(403);
    }
    expect((await persisted(fixture.userId)).user_id).toBeNull();
  });

  it('revokes authenticated grants on logout, including replayed old cookies', async () => {
    const fixture = await enrolled();
    const stale = (
      await admin.query(
        "SELECT sid, sess, expire FROM session WHERE sess::jsonb #>> '{authenticatedMfa,userId}' = $1",
        [fixture.userId],
      )
    ).rows[0];
    expect(Boolean(stale)).toBe(true);
    expect((await fixture.recipient.post('/api/auth/logout', {})).status).toBe(
      201,
    );
    await fixture.recipient.browser.get('/api/learning').expect(403);
    await state(fixture.recipient, 'anonymous');
    await request(runtime.application.getHttpServer())
      .get('/api/learning')
      .set('cookie', fixture.cookie)
      .expect(403);
    await admin.query(
      'INSERT INTO session (sid, sess, expire) VALUES ($1, $2, $3) ON CONFLICT (sid) DO UPDATE SET sess = EXCLUDED.sess, expire = EXCLUDED.expire',
      [stale.sid, stale.sess, stale.expire],
    );
    await request(runtime.application.getHttpServer())
      .get('/api/learning')
      .set('cookie', fixture.cookie)
      .expect(403);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM mfa_challenge WHERE user_id = $1 AND revoked_at IS NOT NULL',
          [fixture.userId],
        )
      ).rows[0].count,
    ).toBe(1);
  });

  it('rolls back enrollment, password challenges, factor consumption and logout when mandatory audit fails', async () => {
    const fresh = await activated();
    const fixture = await enrolled();
    const pending = await login(fixture.email);
    await admin.query('REVOKE INSERT ON audit_event FROM aegis_api');
    try {
      expect(
        (await fresh.recipient.post('/api/auth/enrollment', {})).status,
      ).toBe(500);
      expect((await persisted(fresh.userId)).user_id).toBeNull();
      const initial = Number(
        (
          await admin.query(
            'SELECT count(*) FROM mfa_challenge WHERE user_id = $1',
            [fresh.userId],
          )
        ).rows[0].count,
      );
      expect(
        (
          await actor().post('/api/auth/password', {
            email: fresh.email,
            password,
          })
        ).status,
      ).toBe(500);
      expect(
        Number(
          (
            await admin.query(
              'SELECT count(*) FROM mfa_challenge WHERE user_id = $1',
              [fresh.userId],
            )
          ).rows[0].count,
        ),
      ).toBe(initial);
      expect(
        (await factor(pending, fixture.recoveryCodes[0]!, 'recovery')).status,
      ).toBe(500);
      expect(
        (
          await admin.query(
            'SELECT count(*)::int AS count FROM recovery_code WHERE user_id = $1 AND consumed_at IS NOT NULL',
            [fixture.userId],
          )
        ).rows[0].count,
      ).toBe(0);
      expect(
        (await fixture.recipient.post('/api/auth/logout', {})).status,
      ).toBe(500);
      await fixture.recipient.browser.get('/api/learning').expect(200);
    } finally {
      await admin.query('GRANT INSERT ON audit_event TO aegis_api');
    }
    expect(
      (await factor(pending, fixture.recoveryCodes[0]!, 'recovery')).status,
    ).toBe(201);
  });

  it('rolls back first TOTP verification, activation and code issuance when mandatory audit fails', async () => {
    const fixture = await activated();
    const enrollment = await fixture.recipient.post('/api/auth/enrollment', {});
    const secret: string = enrollment.body.secret;
    await admin.query('REVOKE INSERT ON audit_event FROM aegis_api');
    try {
      expect((await factor(fixture.recipient, code(secret, -1))).status).toBe(
        500,
      );
    } finally {
      await admin.query('GRANT INSERT ON audit_event TO aegis_api');
    }
    const stored = await persisted(fixture.userId);
    expect(stored.status).toBe('INVITED');
    expect(stored.verified_at).toBeNull();
    expect(stored.last_step).toBe('-1');
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM recovery_code WHERE user_id = $1',
          [fixture.userId],
        )
      ).rows[0].count,
    ).toBe(0);
    expect((await factor(fixture.recipient, code(secret, -1))).status).toBe(
      201,
    );
  });

  describe('session device binding (SRS M06-05)', () => {
    async function binding(userId: string) {
      return (
        await admin.query(
          'SELECT device_digest, network_digest, step_up_required_at, revoked_at FROM mfa_challenge WHERE user_id = $1 AND consumed_at IS NOT NULL ORDER BY consumed_at DESC LIMIT 1',
          [userId],
        )
      ).rows[0];
    }
    async function audited(userId: string, action: string) {
      return (
        await admin.query(
          'SELECT outcome FROM audit_event WHERE actor_id = $1 AND action = $2 ORDER BY created_at',
          [userId, action],
        )
      ).rows.map((row: { outcome: string }) => row.outcome);
    }
    const firefox =
      'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';

    it('records only digests of the device family and network at sign-in', async () => {
      const fixture = await enrolled();
      const row = await binding(fixture.userId);
      expect(row.device_digest).toMatch(/^[0-9a-f]{64}$/);
      expect(row.network_digest).toMatch(/^[0-9a-f]{64}$/);
      expect(row.step_up_required_at).toBeNull();
      await fixture.recipient.browser.get('/api/learning').expect(200);
    });

    it('revokes the session when a different browser family presents the cookie', async () => {
      const fixture = await enrolled();
      await fixture.recipient.browser
        .get('/api/learning')
        .set('user-agent', firefox)
        .expect(403);
      expect((await binding(fixture.userId)).revoked_at).not.toBeNull();
      // Revocation is permanent: the original browser cannot resume either.
      await fixture.recipient.browser.get('/api/learning').expect(403);
      await state(fixture.recipient, 'anonymous');
      expect(await audited(fixture.userId, 'auth.session.binding')).toEqual([
        'device-drift-revoked',
      ]);
    });

    it('suspends a session on a new network until a fresh TOTP step-up, then rebinds', async () => {
      const fixture = await enrolled();
      // Simulate the session having been bound on another /24.
      await admin.query(
        "UPDATE mfa_challenge SET network_digest = repeat('a', 64) WHERE user_id = $1 AND consumed_at IS NOT NULL",
        [fixture.userId],
      );
      await fixture.recipient.browser.get('/api/learning').expect(403);
      await state(fixture.recipient, 'step-up-required');
      expect(
        (await binding(fixture.userId)).step_up_required_at,
      ).not.toBeNull();
      // A wrong or replayed code does not lift the suspension.
      expect(
        (
          await fixture.recipient.post('/api/auth/step-up', {
            code: '000000',
            method: 'totp',
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fixture.recipient.post('/api/auth/step-up', {
            code: code(fixture.secret, -1),
            method: 'totp',
          })
        ).status,
      ).toBe(403);
      await fixture.recipient.browser.get('/api/learning').expect(403);
      const verified = await fixture.recipient.post('/api/auth/step-up', {
        code: code(fixture.secret, 0),
        method: 'totp',
      });
      expect(verified.status).toBe(201);
      expect(verified.body).toEqual({ status: 'authenticated' });
      // The session identifier rotates on re-elevation.
      expect(responseCookie(verified)).not.toBe(fixture.cookie);
      const row = await binding(fixture.userId);
      expect(row.step_up_required_at).toBeNull();
      expect(row.network_digest).not.toBe('a'.repeat(64));
      await fixture.recipient.browser.get('/api/learning').expect(200);
      expect(await audited(fixture.userId, 'auth.session.binding')).toEqual([
        'network-drift-step-up',
      ]);
      expect(await audited(fixture.userId, 'auth.step-up')).toEqual([
        'denied',
        'denied',
        'verified',
      ]);
    });

    it('refuses step-up from a different browser family and on an unsuspended session', async () => {
      const fixture = await enrolled();
      expect(
        (
          await fixture.recipient.post('/api/auth/step-up', {
            code: code(fixture.secret, 0),
            method: 'totp',
          })
        ).status,
      ).toBe(403);
      await admin.query(
        "UPDATE mfa_challenge SET network_digest = repeat('b', 64) WHERE user_id = $1 AND consumed_at IS NOT NULL",
        [fixture.userId],
      );
      const csrf = (
        await fixture.recipient.browser.get('/api/local-probe/csrf')
      ).body.csrfToken;
      const foreign = await fixture.recipient.browser
        .post('/api/auth/step-up')
        .set('origin', 'http://127.0.0.1:3000')
        .set('x-csrf-token', csrf)
        .set('user-agent', firefox)
        .send({ code: code(fixture.secret, 1), method: 'totp' });
      expect(foreign.status).toBe(403);
    });

    it('binds a session that predates binding on its first request', async () => {
      const fixture = await enrolled();
      await admin.query(
        'UPDATE mfa_challenge SET device_digest = NULL, network_digest = NULL WHERE user_id = $1',
        [fixture.userId],
      );
      await fixture.recipient.browser.get('/api/learning').expect(200);
      expect((await binding(fixture.userId)).device_digest).toMatch(
        /^[0-9a-f]{64}$/,
      );
    });
  });
});
