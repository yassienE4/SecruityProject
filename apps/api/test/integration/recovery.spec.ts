import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { generateSync } from 'otplib';
import { previousTotpEpoch } from '../helpers/totp';
import { createApplication } from '../../src/create-app';
import { readEnvironment } from '../../src/environment';
import { decryptMail } from '../../src/mail-crypto';
import { tokenDigest } from '../../src/invitation-crypto';
import {
  seedAccount,
  seedPrivilegedRole,
  seedRecoveryAuthority,
  seedSupportOfficer,
  type SeededAccount,
} from '../helpers/recovery';

const password = 'river lantern cotton orbit 472!';
const replacement = 'harbour tundra violet compass 518!';

describe('assisted recovery and account lifecycle through HTTP and real PostgreSQL', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;

  beforeAll(async () => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable database required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    runtime = await createApplication();
  });
  afterAll(async () => {
    await runtime?.close();
    await admin?.end();
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM identity_attempt');
  });

  function actor() {
    const browser = request.agent(runtime.application.getHttpServer());
    return {
      browser,
      async post(path: string, body: object = {}) {
        const csrf = (await browser.get('/api/auth/csrf')).body.csrfToken;
        return browser
          .post(path)
          .set('origin', 'http://127.0.0.1:3000')
          .set('x-csrf-token', csrf)
          .send(body);
      },
    };
  }
  type Actor = ReturnType<typeof actor>;

  async function enrolled(input: { personId?: string; email?: string } = {}) {
    const fixture = await seedAccount(admin, input);
    const session = actor();
    expect(
      (
        await session.post('/api/activation', {
          token: fixture.token,
          password,
        })
      ).status,
    ).toBe(201);
    const enrollment = await session.post('/api/auth/enrollment');
    expect(enrollment.status).toBe(201);
    const secret: string = enrollment.body.secret;
    const verified = await session.post('/api/auth/factor', {
      code: generateSync({
        secret,
        epoch: await previousTotpEpoch(),
      }),
      method: 'totp',
    });
    expect(verified.status).toBe(201);
    return { ...fixture, session };
  }

  async function officerWith(actions: readonly string[]) {
    const officer = await enrolled();
    await seedSupportOfficer(admin, { userId: officer.userId, actions });
    return officer;
  }

  function record(officer: { session: Actor }, account: SeededAccount) {
    return officer.session.post('/api/recovery/requests', {
      accountEmail: account.email,
      verificationMethod: 'TELEPHONE_CALLBACK',
      channel: 'REGISTRY_TELEPHONE',
    });
  }

  async function completionToken(requestId: string) {
    // The bearer token only ever exists as a hash plus transient ciphertext in
    // the notification row; the fixture reads that one queued secret exactly as
    // the worker would, before any delivery erases it.
    const mail = (
      await admin.query(
        `SELECT notification.token_id, notification.encrypted_secret,
           notification.secret_purpose
         FROM notification
         JOIN action_token token ON token.id = notification.token_id
         WHERE token.recovery_request_id = $1`,
        [requestId],
      )
    ).rows[0];
    if (!mail?.encrypted_secret)
      throw new Error('Expected captured recovery mail');
    return decryptMail(
      mail.secret_purpose,
      mail.token_id,
      mail.encrypted_secret,
    );
  }

  it('records known-person verification without documents and enters a restricted expiring state', async () => {
    const support = await officerWith(['recovery.record', 'recovery.read']);
    const user = await enrolled();
    const created = await record(support, user);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      status: 'APPROVED',
      privileged: false,
      version: 1,
    });
    expect(created.body.expiresAt).toBeTruthy();
    const stored = (
      await admin.query(
        'SELECT status, auth_version FROM user_account WHERE id = $1',
        [user.userId],
      )
    ).rows[0];
    expect(stored.status).toBe('RECOVERY_HOLD');
    await user.session.browser.get('/api/learning').expect(403);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM mfa_challenge WHERE user_id = $1 AND revoked_at IS NULL',
          [user.userId],
        )
      ).rows[0].count,
    ).toBe(0);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM totp_factor WHERE user_id = $1',
          [user.userId],
        )
      ).rows[0].count,
    ).toBe(0);
    // Metadata only: no column can hold an identity document or free text.
    const columns = (
      await admin.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'recovery_request'",
      )
    ).rows.map((row) => row.column_name as string);
    expect(
      columns.some((column) =>
        /document|upload|attachment|note|comment/i.test(column),
      ),
    ).toBe(false);
    expect(
      (
        await admin.query(
          "SELECT count(*)::int AS count FROM audit_event WHERE target_id = $1 AND action = 'recovery.recorded'",
          [created.body.id],
        )
      ).rows[0].count,
    ).toBe(1);
    // The support officer gained no coursework scope: the scoped authorization
    // probe stays empty rather than the bare session probe being denied.
    expect(
      (
        await support.session.browser.get(
          '/api/permission-probe/resources?kind=learning',
        )
      ).body,
    ).toMatchObject({ items: [], total: 0 });
  });

  it('holds privileged recovery when no independent authority exists and never releases the hold', async () => {
    const support = await officerWith(['recovery.record', 'recovery.read']);
    const target = await enrolled();
    await seedPrivilegedRole(admin, { userId: target.userId });
    // "No independent authority" is a database-wide condition, so an approver
    // another suite left behind would turn this into PENDING_APPROVAL. Suspend
    // every live grant for the recording and restore exactly those rows.
    const suspended = await admin.query<{ id: string }>(
      "UPDATE permission_grant SET revoked_at = clock_timestamp() WHERE action = 'recovery.approve' AND revoked_at IS NULL RETURNING id",
    );
    let held;
    try {
      held = await record(support, target);
    } finally {
      await admin.query(
        'UPDATE permission_grant SET revoked_at = NULL WHERE id = ANY($1::uuid[])',
        [suspended.rows.map((row) => row.id)],
      );
    }
    expect(held.status).toBe(201);
    expect(held.body).toMatchObject({ status: 'HELD', privileged: true });
    // Nothing about the target changed while held.
    expect(
      (
        await admin.query('SELECT status FROM user_account WHERE id = $1', [
          target.userId,
        ])
      ).rows[0].status,
    ).toBe('ACTIVE');
    await target.session.browser.get('/api/learning').expect(200);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM action_token WHERE user_id = $1 AND purpose = $2',
          [target.userId, 'ASSISTED_RECOVERY'],
        )
      ).rows[0].count,
    ).toBe(0);
    // An existing independent authority can still not release an unreleased hold.
    const authority = await enrolled();
    await seedRecoveryAuthority(admin, { userId: authority.userId });
    expect(
      (
        await authority.session.post(
          `/api/recovery/requests/${held.body.id}/decision`,
          {
            decision: 'APPROVE',
            expectedVersion: '0',
            expectedStatus: 'HELD',
          },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await admin.query('SELECT status FROM recovery_request WHERE id = $1', [
          held.body.id,
        ])
      ).rows[0].status,
    ).toBe('HELD');
  });

  it('rejects same-person approval and lost approver authority at commit', async () => {
    // Two accounts of one person are still one person.
    const personId = randomUUID();
    const support = await officerWith(['recovery.record', 'recovery.read']);
    const linked = await enrolled({ personId });
    await seedRecoveryAuthority(admin, { userId: linked.userId });
    const target = await enrolled({ personId });
    await seedPrivilegedRole(admin, { userId: target.userId });
    const authority = await enrolled();
    const delegation = await seedRecoveryAuthority(admin, {
      userId: authority.userId,
    });
    const created = await record(support, target);
    expect(created.body.status).toBe('PENDING_APPROVAL');
    expect(
      (
        await linked.session.post(
          `/api/recovery/requests/${created.body.id}/decision`,
          {
            decision: 'APPROVE',
            expectedVersion: '0',
            expectedStatus: 'PENDING_APPROVAL',
          },
        )
      ).status,
    ).toBe(403);
    // Authority revoked while the decision is being made.
    await admin.query(
      "UPDATE permission_grant SET revoked_at = clock_timestamp() WHERE assignment_id = $1 AND action = 'recovery.approve'",
      [delegation.assignmentId],
    );
    expect(
      (
        await authority.session.post(
          `/api/recovery/requests/${created.body.id}/decision`,
          {
            decision: 'APPROVE',
            expectedVersion: '0',
            expectedStatus: 'PENDING_APPROVAL',
          },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await admin.query('SELECT status FROM recovery_request WHERE id = $1', [
          created.body.id,
        ])
      ).rows[0].status,
    ).toBe('PENDING_APPROVAL');
    expect(
      (
        await admin.query('SELECT status FROM user_account WHERE id = $1', [
          target.userId,
        ])
      ).rows[0].status,
    ).toBe('ACTIVE');
    // Restoring the exact grant makes the same decision succeed once.
    await admin.query(
      "UPDATE permission_grant SET revoked_at = NULL WHERE assignment_id = $1 AND action = 'recovery.approve'",
      [delegation.assignmentId],
    );
    expect(
      (
        await authority.session.post(
          `/api/recovery/requests/${created.body.id}/decision`,
          {
            decision: 'APPROVE',
            expectedVersion: '0',
            expectedStatus: 'PENDING_APPROVAL',
          },
        )
      ).status,
    ).toBe(201);
  });

  it('completes at most one recovery under concurrent token consumption', async () => {
    const support = await officerWith(['recovery.record', 'recovery.read']);
    const user = await enrolled();
    const created = await record(support, user);
    expect(created.status).toBe(201);
    const token = await completionToken(created.body.id);
    const [a, b] = await Promise.all([
      actor().post('/api/recovery/complete', { token, password: replacement }),
      actor().post('/api/recovery/complete', { token, password: replacement }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 400]);
    expect(
      (
        await admin.query(
          "SELECT count(*)::int AS count FROM recovery_request WHERE user_id = $1 AND status = 'COMPLETED'",
          [user.userId],
        )
      ).rows[0].count,
    ).toBe(1);
    expect(
      (
        await admin.query(
          "SELECT count(*)::int AS count FROM audit_event WHERE target_id = $1 AND action = 'recovery.completed' AND outcome = 'mfa-required'",
          [created.body.id],
        )
      ).rows[0].count,
    ).toBe(1);
  });

  it('rejects wrong-purpose, expired and reused completion tokens', async () => {
    const support = await officerWith(['recovery.record', 'recovery.read']);
    const user = await enrolled();
    const created = await record(support, user);
    const token = await completionToken(created.body.id);
    // Purpose is bound to the request by a database constraint, so a recovery
    // token cannot even be relabelled as a reset token by a privileged mistake.
    await expect(
      admin.query(
        "UPDATE action_token SET purpose = 'PASSWORD_RESET' WHERE recovery_request_id = $1",
        [created.body.id],
      ),
    ).rejects.toThrow('action_token_recovery_purpose');
    // The same digest submitted to the reset endpoint is rejected because the
    // service also filters on purpose, not merely on the hash.
    expect(
      (
        await actor().post('/api/credentials/password-reset', {
          token,
          password: replacement,
        })
      ).status,
    ).toBe(400);
    await admin.query(
      "UPDATE action_token SET created_at = clock_timestamp() - interval '2 hours', expires_at = clock_timestamp() - interval '1 minute' WHERE recovery_request_id = $1",
      [created.body.id],
    );
    expect(
      (
        await actor().post('/api/recovery/complete', {
          token,
          password: replacement,
        })
      ).status,
    ).toBe(400);
    await admin.query(
      "UPDATE action_token SET created_at = clock_timestamp(), expires_at = clock_timestamp() + interval '30 minutes' WHERE recovery_request_id = $1",
      [created.body.id],
    );
    const ok = await actor().post('/api/recovery/complete', {
      token,
      password: replacement,
    });
    expect(ok.status).toBe(201);
    expect(ok.body).toEqual({ status: 'mfa-required', authenticated: false });
    expect(
      (
        await actor().post('/api/recovery/complete', {
          token,
          password: replacement,
        })
      ).status,
    ).toBe(400);
  });

  it('keeps the account restricted until fresh password and fresh MFA both complete', async () => {
    const support = await officerWith(['recovery.record', 'recovery.read']);
    const user = await enrolled();
    const created = await record(support, user);
    const token = await completionToken(created.body.id);
    const resumed = actor();
    expect(
      (
        await resumed.post('/api/recovery/complete', {
          token,
          password: replacement,
        })
      ).status,
    ).toBe(201);
    expect((await resumed.browser.get('/api/auth/session')).body).toEqual({
      status: 'mfa-enrollment',
    });
    await resumed.browser.get('/api/learning').expect(403);
    // The old password is dead.
    expect(
      (
        await actor().post('/api/auth/password', {
          email: user.email,
          password,
        })
      ).status,
    ).toBe(403);
    const enrollment = await resumed.post('/api/auth/enrollment');
    expect(enrollment.status).toBe(201);
    const secret: string = enrollment.body.secret;
    const verified = await resumed.post('/api/auth/factor', {
      code: generateSync({
        secret,
        epoch: await previousTotpEpoch(),
      }),
      method: 'totp',
    });
    expect(verified.status).toBe(201);
    expect(verified.body.recoveryCodes).toHaveLength(10);
    await resumed.browser.get('/api/learning').expect(200);
    expect(
      (
        await actor().post('/api/auth/password', {
          email: user.email,
          password: replacement,
        })
      ).status,
    ).toBe(201);
  });

  it('does not let a password reset bypass MFA', async () => {
    const user = await enrolled();
    const token = randomBytes(32).toString('base64url');
    await admin.query(
      "INSERT INTO action_token(id,user_id,purpose,token_hash,expires_at) VALUES ($1,$2,'PASSWORD_RESET',$3,clock_timestamp()+interval '30 minutes')",
      [randomUUID(), user.userId, tokenDigest(token)],
    );
    const reset = await actor().post('/api/credentials/password-reset', {
      token,
      password: replacement,
    });
    expect(reset.status).toBe(201);
    expect(reset.body).toEqual({
      status: 'mfa-required',
      authenticated: false,
    });
    // A reset cannot leave a password-only usable account behind: the account is
    // restricted exactly like assisted recovery until a fresh factor verifies.
    expect(
      (
        await admin.query('SELECT status FROM user_account WHERE id = $1', [
          user.userId,
        ])
      ).rows[0].status,
    ).toBe('RECOVERY_HOLD');
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM totp_factor WHERE user_id = $1',
          [user.userId],
        )
      ).rows[0].count,
    ).toBe(0);
    // The session that triggered the reset is no longer authenticated.
    await user.session.browser.get('/api/learning').expect(403);
    const fresh = actor();
    expect(
      (
        await fresh.post('/api/auth/password', {
          email: user.email,
          password: replacement,
        })
      ).status,
    ).toBe(201);
    expect((await fresh.browser.get('/api/auth/session')).body).toEqual({
      status: 'mfa-enrollment',
    });
    await fresh.browser.get('/api/learning').expect(403);
  });

  it('denies the very next request after suspension without relogin', async () => {
    const security = await officerWith(['account.suspend', 'recovery.read']);
    const user = await enrolled();
    await user.session.browser.get('/api/learning').expect(200);
    const suspended = await security.session.post(
      '/api/accounts/lifecycle/suspend',
      {
        accountEmail: user.email,
        reason: 'SECURITY_INCIDENT',
        expectedStatus: 'ACTIVE',
      },
    );
    expect(suspended.status).toBe(201);
    expect(suspended.body).toEqual({ status: 'SUSPENDED' });
    await user.session.browser.get('/api/learning').expect(403);
    expect((await user.session.browser.get('/api/auth/session')).body).toEqual({
      status: 'anonymous',
    });
    // Suspension is not a password problem: sign-in is refused too.
    expect(
      (
        await actor().post('/api/auth/password', {
          email: user.email,
          password,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await admin.query(
          "SELECT count(*)::int AS count FROM audit_event WHERE action = 'account.suspended' AND target_id = $1",
          [user.userId],
        )
      ).rows[0].count,
    ).toBe(1);
  });

  it('closes an account without cascade-deleting retained academic history', async () => {
    const security = await officerWith(['account.close', 'recovery.read']);
    const user = await enrolled();
    const organization = randomUUID();
    const offering = randomUUID();
    await admin.query(
      'INSERT INTO permission_organization(id,label) VALUES ($1,$2)',
      [organization, 'Synthetic retained organization'],
    );
    await admin.query(
      'INSERT INTO permission_offering(id,org_unit_id) VALUES ($1,$2)',
      [offering, organization],
    );
    const relationship = randomUUID();
    await admin.query(
      "INSERT INTO permission_relationship(id,person_id,offering_id,kind) VALUES ($1,$2,$3,'ENROLLMENT')",
      [relationship, user.personId, offering],
    );
    const resource = randomUUID();
    await admin.query(
      "INSERT INTO permission_resource(id,offering_id,owner_person_id,kind,label,published) VALUES ($1,$2,$3,'grade','Retained synthetic grade',true)",
      [resource, offering, user.personId],
    );
    const closed = await security.session.post(
      '/api/accounts/lifecycle/close',
      {
        accountEmail: user.email,
        reason: 'STUDENT_WITHDRAWAL',
        expectedStatus: 'ACTIVE',
      },
    );
    expect(closed.status).toBe(201);
    expect(closed.body).toEqual({ status: 'CLOSED' });
    await user.session.browser.get('/api/learning').expect(403);
    expect(
      (
        await admin.query(
          `SELECT (SELECT count(*)::int FROM user_account WHERE id = $1) AS accounts,
            (SELECT count(*)::int FROM person WHERE id = $2) AS persons,
            (SELECT count(*)::int FROM permission_relationship WHERE id = $3) AS relationships,
            (SELECT count(*)::int FROM permission_resource WHERE id = $4) AS resources`,
          [user.userId, user.personId, relationship, resource],
        )
      ).rows[0],
    ).toEqual({ accounts: 1, persons: 1, relationships: 1, resources: 1 });
    // A closed account is not resurrectable through the same workflow.
    expect(
      (
        await security.session.post('/api/accounts/lifecycle/suspend', {
          accountEmail: user.email,
          reason: 'SECURITY_INCIDENT',
          expectedStatus: 'CLOSED',
        })
      ).status,
    ).toBe(403);
  });

  it('signs out everywhere without destroying factors or recovery codes', async () => {
    const user = await enrolled();
    await user.session.browser.get('/api/learning').expect(200);
    const signedOut = await user.session.post(
      '/api/accounts/sessions/revoke-all',
    );
    expect(signedOut.status).toBe(201);
    expect(signedOut.body).toEqual({ status: 'signed-out-everywhere' });
    await user.session.browser.get('/api/learning').expect(403);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM recovery_code WHERE user_id = $1',
          [user.userId],
        )
      ).rows[0].count,
    ).toBe(10);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM totp_factor WHERE user_id = $1 AND verified_at IS NOT NULL',
          [user.userId],
        )
      ).rows[0].count,
    ).toBe(1);
  });

  it('rolls back every mutation when its mandatory audit write fails', async () => {
    const support = await officerWith(['recovery.record', 'recovery.read']);
    const user = await enrolled();
    await admin.query(
      "CREATE FUNCTION recovery_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action LIKE 'recovery.%' OR NEW.action LIKE 'account.%' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF; RETURN NEW; END $$",
    );
    await admin.query(
      'CREATE TRIGGER recovery_test_failure BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION recovery_test_failure()',
    );
    try {
      expect((await record(support, user)).status).toBe(500);
    } finally {
      await admin.query(
        'DROP TRIGGER recovery_test_failure ON audit_event; DROP FUNCTION recovery_test_failure()',
      );
    }
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM recovery_request WHERE user_id = $1',
          [user.userId],
        )
      ).rows[0].count,
    ).toBe(0);
    expect(
      (
        await admin.query('SELECT status FROM user_account WHERE id = $1', [
          user.userId,
        ])
      ).rows[0].status,
    ).toBe('ACTIVE');
    await user.session.browser.get('/api/learning').expect(200);
  });

  it('returns generic errors that do not enumerate accounts', async () => {
    const support = await officerWith(['recovery.record', 'recovery.read']);
    const unknown = await record(support, {
      email: `unknown-${randomUUID()}@example.invalid`,
    } as SeededAccount);
    const closedTarget = await enrolled();
    await admin.query(
      "UPDATE user_account SET status = 'CLOSED', disabled_at = clock_timestamp() WHERE id = $1",
      [closedTarget.userId],
    );
    const closed = await record(support, closedTarget);
    expect(unknown.status).toBe(403);
    expect(closed.status).toBe(unknown.status);
    expect(closed.body).toEqual(unknown.body);
    expect(JSON.stringify(unknown.body)).not.toMatch(
      /unknown|closed|not found|exists/i,
    );
    // Scoped coursework access is still empty, not granted by the denial.
    expect(
      (
        await support.session.browser.get(
          '/api/permission-probe/resources?kind=learning',
        )
      ).body,
    ).toMatchObject({ items: [], total: 0 });
  });

  it('rejects unexpected fields, wrong origin, missing CSRF and callers without the exact action', async () => {
    const support = await officerWith(['recovery.record', 'recovery.read']);
    const user = await enrolled();
    expect(
      (
        await support.session.post('/api/recovery/requests', {
          accountEmail: user.email,
          verificationMethod: 'TELEPHONE_CALLBACK',
          channel: 'REGISTRY_TELEPHONE',
          identityDocument: 'synthetic-not-allowed',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await support.session.post('/api/recovery/requests', {
          accountEmail: user.email,
          verificationMethod: 'TELEPHONE_CALLBACK',
          channel: 'PIGEON',
        })
      ).status,
    ).toBe(400);
    const body = {
      accountEmail: user.email,
      verificationMethod: 'IN_PERSON',
      channel: 'IN_PERSON_DESK',
    };
    const csrf = (await support.session.browser.get('/api/auth/csrf')).body
      .csrfToken;
    await support.session.browser
      .post('/api/recovery/requests')
      .set('origin', 'https://attacker.invalid')
      .set('x-csrf-token', csrf)
      .send(body)
      .expect(403);
    await support.session.browser
      .post('/api/recovery/requests')
      .set('origin', 'http://127.0.0.1:3000')
      .send(body)
      .expect(403);
    expect(
      (
        await user.session.post('/api/recovery/requests', {
          accountEmail: support.email,
          verificationMethod: 'IN_PERSON',
          channel: 'IN_PERSON_DESK',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await actor().post('/api/recovery/requests', {
          accountEmail: user.email,
          verificationMethod: 'IN_PERSON',
          channel: 'IN_PERSON_DESK',
        })
      ).status,
    ).toBe(403);
    // The support officer cannot suspend or close.
    expect(
      (
        await support.session.post('/api/accounts/lifecycle/suspend', {
          accountEmail: user.email,
          reason: 'SECURITY_INCIDENT',
          expectedStatus: 'ACTIVE',
        })
      ).status,
    ).toBe(403);
  });
});
