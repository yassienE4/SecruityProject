import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { generateSync } from 'otplib';
import { createApplication } from '../../src/create-app';
import { readEnvironment } from '../../src/environment';
import { tokenDigest } from '../../src/invitation-crypto';
import { SoftwareAuthenticator } from '../helpers/webauthn';

/**
 * SRS M01-07: passkeys as an alternative second factor, through Nest and real
 * PostgreSQL, answered by a software authenticator that produces the same
 * bytes a browser and a FIDO2 authenticator would.
 */
describe('WebAuthn passkeys (SRS M01-07)', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  const password = 'river lantern cotton orbit 472!';
  const origin = 'http://127.0.0.1:3000';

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
        const csrf = (await browser.get('/api/auth/csrf')).body.csrfToken;
        return browser
          .post(path)
          .set('origin', origin)
          .set('x-csrf-token', csrf)
          .send(body);
      },
    };
  }
  type Actor = ReturnType<typeof actor>;

  async function enrolled() {
    const recipient = actor();
    const userId = randomUUID();
    const personId = randomUUID();
    const email = `passkey-${userId}@example.invalid`;
    const token = randomBytes(32).toString('base64url');
    await admin.query('INSERT INTO person (id, display_name) VALUES ($1, $2)', [
      personId,
      'Synthetic passkey holder',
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
    const enrollment = await recipient.post('/api/auth/enrollment', {});
    const secret: string = enrollment.body.secret;
    expect(
      (
        await recipient.post('/api/auth/factor', {
          code: generateSync({
            secret,
            epoch: (Math.floor(Date.now() / 30000) - 1) * 30,
          }),
          method: 'totp',
        })
      ).status,
    ).toBe(201);
    return { userId, email, recipient, secret };
  }

  async function register(holder: Actor, authenticator: SoftwareAuthenticator) {
    const options = await holder.post('/api/account/passkeys/options', {});
    expect(options.status).toBe(201);
    expect(options.body.options).toMatchObject({
      rp: { id: '127.0.0.1' },
      attestation: 'none',
      authenticatorSelection: expect.objectContaining({
        userVerification: 'required',
      }),
    });
    return holder.post('/api/account/passkeys', {
      name: 'Synthetic laptop',
      response: authenticator.register(options.body.options),
    });
  }

  async function passwordOnly(email: string) {
    const recipient = actor();
    expect(
      (await recipient.post('/api/auth/password', { email, password })).status,
    ).toBe(201);
    return recipient;
  }

  async function audit(userId: string, action: string, outcome: string) {
    return (
      await admin.query(
        'SELECT count(*)::int AS total FROM audit_event WHERE actor_id = $1 AND action = $2 AND outcome = $3',
        [userId, action, outcome],
      )
    ).rows[0].total as number;
  }

  it('registers a passkey after a fresh sign-in and signs in with password plus passkey', async () => {
    const holder = await enrolled();
    const authenticator = new SoftwareAuthenticator();
    const registered = await register(holder.recipient, authenticator);
    expect(registered.status).toBe(201);
    const listed = await holder.recipient.browser.get('/api/account/passkeys');
    expect(listed.body.items).toEqual([
      expect.objectContaining({
        id: registered.body.id,
        name: 'Synthetic laptop',
        deviceType: 'singleDevice',
      }),
    ]);
    // Only the public key is stored.
    const stored = (
      await admin.query(
        'SELECT credential_id, octet_length(public_key) AS length FROM webauthn_credential WHERE id = $1',
        [registered.body.id],
      )
    ).rows[0];
    expect(stored.credential_id).toBe(authenticator.id);
    expect(stored.length).toBeGreaterThan(60);

    const fresh = await passwordOnly(holder.email);
    expect((await fresh.browser.get('/api/auth/session')).body.status).toBe(
      'mfa-challenge',
    );
    const options = await fresh.post('/api/auth/passkey/options', {});
    expect(options.status).toBe(201);
    expect(options.body.purpose).toBe('sign-in');
    expect(options.body.options.allowCredentials).toEqual([
      expect.objectContaining({ id: authenticator.id }),
    ]);
    const signedIn = await fresh.post('/api/auth/passkey', {
      response: authenticator.authenticate(options.body.options),
    });
    expect(signedIn.status).toBe(201);
    expect(signedIn.body).toEqual({ status: 'authenticated' });
    expect((await fresh.browser.get('/api/auth/session')).body.status).toBe(
      'authenticated',
    );
    expect((await fresh.browser.get('/api/learning')).status).toBe(200);
    expect(await audit(holder.userId, 'auth.passkey', 'authenticated')).toBe(1);
  });

  it('refuses a replayed, wrong-origin, unverified or cloned assertion and another account’s passkey', async () => {
    const holder = await enrolled();
    const authenticator = new SoftwareAuthenticator();
    expect((await register(holder.recipient, authenticator)).status).toBe(201);

    const attempt = async (
      tamper: (options: { challenge: string }) => object,
    ) => {
      const recipient = await passwordOnly(holder.email);
      const options = await recipient.post('/api/auth/passkey/options', {});
      expect(options.status).toBe(201);
      const response = await recipient.post('/api/auth/passkey', {
        response: tamper(options.body.options),
      });
      return { recipient, options: options.body.options, response };
    };

    // Wrong origin (a phishing look-alike) and no user verification.
    expect(
      (
        await attempt((options) =>
          authenticator.authenticate(options, {
            origin: 'https://aegis-login.example',
          }),
        )
      ).response.status,
    ).toBe(403);
    expect(
      (
        await attempt((options) =>
          authenticator.authenticate(options, { userVerified: false }),
        )
      ).response.status,
    ).toBe(403);

    // A good assertion succeeds once; the same challenge cannot be answered
    // again, even with a fresh signature.
    const good = await attempt((options) =>
      authenticator.authenticate(options),
    );
    expect(good.response.status).toBe(201);
    const replayed = await good.recipient.post('/api/auth/passkey', {
      response: authenticator.authenticate(good.options),
    });
    expect(replayed.status).toBe(403);

    // A signature counter that does not move forward means a cloned key: the
    // copy presents the counter the server already recorded.
    authenticator.signCount = Number(
      (
        await admin.query(
          'SELECT sign_count FROM webauthn_credential WHERE credential_id = $1',
          [authenticator.id],
        )
      ).rows[0].sign_count,
    );
    expect(
      (
        await attempt((options) =>
          authenticator.authenticate(options, { advanceCounter: false }),
        )
      ).response.status,
    ).toBe(403);

    // Another account's credential is not in this account's allow list.
    const other = await enrolled();
    const otherKey = new SoftwareAuthenticator();
    expect((await register(other.recipient, otherKey)).status).toBe(201);
    expect(
      (await attempt((options) => otherKey.authenticate(options))).response
        .status,
    ).toBe(403);
    expect(
      await audit(holder.userId, 'auth.passkey', 'denied'),
    ).toBeGreaterThanOrEqual(4);
  });

  it('needs a sign-in under five minutes old to register, and refuses a malformed attestation', async () => {
    const holder = await enrolled();
    const authenticator = new SoftwareAuthenticator();
    const options = await holder.recipient.post(
      '/api/account/passkeys/options',
      {},
    );
    // Wrong challenge: the ceremony is consumed and the response refused.
    const wrong = await holder.recipient.post('/api/account/passkeys', {
      name: 'Synthetic key',
      response: authenticator.register({ challenge: 'AAAAAAAAAAAAAAAAAAAAAA' }),
    });
    expect(wrong.status).toBe(403);
    // The consumed ceremony cannot be reused with the right challenge either.
    expect(
      (
        await holder.recipient.post('/api/account/passkeys', {
          name: 'Synthetic key',
          response: authenticator.register(options.body.options),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await holder.recipient.post('/api/account/passkeys', {
          name: '<script>',
          response: { id: 'x' },
        })
      ).status,
    ).toBe(400);
    await admin.query(
      "UPDATE mfa_challenge SET consumed_at = consumed_at - interval '6 minutes' WHERE user_id = $1 AND consumed_at IS NOT NULL AND revoked_at IS NULL",
      [holder.userId],
    );
    const stale = await holder.recipient.post(
      '/api/account/passkeys/options',
      {},
    );
    expect(stale.status).toBe(403);
    expect(
      await audit(
        holder.userId,
        'auth.passkey.register',
        'reauthentication-required',
      ),
    ).toBe(1);
  });

  it('accepts a passkey for the network step-up and rebinds the session', async () => {
    const holder = await enrolled();
    const authenticator = new SoftwareAuthenticator();
    expect((await register(holder.recipient, authenticator)).status).toBe(201);
    await admin.query(
      'UPDATE mfa_challenge SET step_up_required_at = clock_timestamp() WHERE user_id = $1 AND consumed_at IS NOT NULL AND revoked_at IS NULL',
      [holder.userId],
    );
    expect(
      (await holder.recipient.browser.get('/api/auth/session')).body.status,
    ).toBe('step-up-required');
    const options = await holder.recipient.post(
      '/api/auth/passkey/options',
      {},
    );
    expect(options.status).toBe(201);
    expect(options.body.purpose).toBe('step-up');
    const verified = await holder.recipient.post('/api/auth/passkey', {
      response: authenticator.authenticate(options.body.options),
    });
    expect(verified.status).toBe(201);
    expect(
      (await holder.recipient.browser.get('/api/auth/session')).body.status,
    ).toBe('authenticated');
    expect(await audit(holder.userId, 'auth.step-up', 'verified')).toBe(1);
  });

  it('revokes a passkey on request and every passkey when the TOTP factor is removed', async () => {
    const holder = await enrolled();
    const first = new SoftwareAuthenticator();
    const second = new SoftwareAuthenticator();
    const one = await register(holder.recipient, first);
    expect(one.status).toBe(201);
    expect((await register(holder.recipient, second)).status).toBe(201);

    expect(
      (
        await holder.recipient.post(
          `/api/account/passkeys/${one.body.id}/revoke`,
          {},
        )
      ).status,
    ).toBe(201);
    // Revoking twice, or someone else's, is a uniform refusal.
    expect(
      (
        await holder.recipient.post(
          `/api/account/passkeys/${one.body.id}/revoke`,
          {},
        )
      ).status,
    ).toBe(403);
    const fresh = await passwordOnly(holder.email);
    const options = await fresh.post('/api/auth/passkey/options', {});
    expect(
      options.body.options.allowCredentials.map(
        (entry: { id: string }) => entry.id,
      ),
    ).toEqual([second.id]);

    // A recovery or closure deletes the factor; the database ends passkeys too.
    await admin.query('DELETE FROM recovery_code WHERE user_id = $1', [
      holder.userId,
    ]);
    await admin.query('DELETE FROM totp_factor WHERE user_id = $1', [
      holder.userId,
    ]);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS live FROM webauthn_credential WHERE user_id = $1 AND revoked_at IS NULL',
          [holder.userId],
        )
      ).rows[0].live,
    ).toBe(0);
    await expect(
      admin.query('DELETE FROM webauthn_credential WHERE user_id = $1', [
        holder.userId,
      ]),
    ).rejects.toThrow(/never deleted/);
  });
});
