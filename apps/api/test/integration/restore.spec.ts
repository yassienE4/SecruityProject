import 'reflect-metadata';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import request from 'supertest';
import { generateSync } from 'otplib';
import { createApplication } from '../../src/create-app';
import { readEnvironment } from '../../src/environment';
import { parseKeyring } from '../../src/keyring';
import { sweepRetention } from '../../src/retention';
import { runAuditExport } from '../../src/audit-export';
import { decryptMail } from '../../src/mail-crypto';
import {
  assertConfirmable,
  checkRestoredConsistency,
  heldStateFindings,
  confirmRestore,
  holdRestoredSystem,
  readOffHostEvents,
  reconcileRevocations,
  recordRestore,
  reportDigest,
  RestoreError,
  sealReport,
  type ReconciliationReport,
} from '../../src/restore';
import { previousTotpEpoch } from '../helpers/totp';
import { startFakeS3, type FakeS3 } from '../helpers/fake-s3';
import {
  seedAccount,
  seedPrivilegedRole,
  seedRecoveryAuthority,
  seedSupportOfficer,
} from '../helpers/recovery';
import { seedAcademicTerm, seedOrgUnit } from '../helpers/catalog';
import { seedMembershipOffering } from '../helpers/membership';

const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';
const replacement = 'harbour tundra violet compass 518!';
const noSleep = async () => undefined;
const keyring = parseKeyring({
  formatVersion: 1,
  keys: [
    {
      purpose: 'audit-checkpoint',
      version: 1,
      id: 'audit-checkpoint-restore-test',
      material: 'a9'.repeat(32),
    },
  ],
});

type Runtime = Awaited<ReturnType<typeof createApplication>>;

/**
 * Clean-host restoration and access reconciliation (#30) through HTTP and real
 * PostgreSQL.
 *
 * The "backup" is a physical copy of a scratch database taken at a known instant;
 * the "clean host" is a second scratch database holding that copy. After the copy,
 * the source keeps running and makes real, audited decisions (a suspension, a
 * closure, a withdrawal, a teaching revocation), exporting them to the off-host
 * object store. The restore procedure then has to discover those decisions from the
 * off-host chain alone, because the copy has never heard of them.
 *
 * Limits, stated rather than implied: the copy is a template clone, not a
 * `pg_restore` of a restic snapshot (the Linux drill covers that path), the object
 * store is a local S3-compatible fixture and not Backblaze B2, and every person
 * here is one author-controlled fixture, so independence is asserted by a separate
 * signing key and not proven.
 */
describe('clean-host restore: hold, reconcile and release through HTTP and real PostgreSQL', () => {
  const suffix = randomBytes(4).toString('hex');
  // The application only ever connects to a database named `aegis_local`, so the
  // clone takes that name for the restored phase and the live database is parked
  // under another name, then swapped back at the end.
  const names = {
    backup: `aegis_rs_bk_${suffix}`,
    parked: `aegis_rs_live_${suffix}`,
  };
  let swapped = false;
  let bootstrap: Pool;
  let s3: FakeS3;
  let source: Awaited<ReturnType<typeof open>>;
  let restored: Awaited<ReturnType<typeof open>>;
  // After the swap the live database is reached with plain pools only.
  let parked: { admin: Pool; worker: Pool };

  const urlFor = (variable: string, database: string) => {
    const url = new URL(process.env[variable]!);
    url.pathname = `/${database}`;
    return url.toString();
  };

  async function open() {
    const runtime = await createApplication();
    const admin = new Pool({
      connectionString: process.env.MIGRATION_DATABASE_URL,
    });
    const worker = new Pool({
      connectionString: process.env.WORKER_DATABASE_URL,
    });
    return { runtime, admin, worker };
  }
  async function close(handle: Awaited<ReturnType<typeof open>>) {
    await handle.runtime.close();
    await Promise.all([handle.admin.end(), handle.worker.end()]);
  }
  /**
   * `CREATE DATABASE … TEMPLATE` and `ALTER DATABASE … RENAME` both refuse while any
   * session is attached. Earlier suites in the same run have finished, but a pool one
   * of them left open keeps an idle backend until its own idle timeout. Those are
   * waited out, not terminated: ending another pool's backend makes that pool emit an
   * unhandled error into this process.
   */
  async function whenUnused(action: () => Promise<unknown>) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await action();
      } catch (error) {
        if (
          attempt >= 80 ||
          !/being accessed by other users/.test(String(error))
        )
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }
  async function cloneLive() {
    await whenUnused(() =>
      bootstrap.query(
        `CREATE DATABASE ${names.backup} TEMPLATE aegis_local OWNER aegis_migrator`,
      ),
    );
    await bootstrap.query(
      `GRANT CONNECT ON DATABASE ${names.backup} TO aegis_api, aegis_worker`,
    );
    await bootstrap.query(`REVOKE ALL ON DATABASE ${names.backup} FROM PUBLIC`);
  }
  async function swap(first: string, second: string, third: string) {
    // first -> parked name, second -> first, with the unused name as scratch.
    await whenUnused(() =>
      bootstrap.query(`ALTER DATABASE ${first} RENAME TO ${third}`),
    );
    await whenUnused(() =>
      bootstrap.query(`ALTER DATABASE ${second} RENAME TO ${first}`),
    );
  }

  function actor(runtime: Runtime) {
    const browser = request.agent(runtime.application.getHttpServer());
    return {
      browser,
      async post(path: string, body: object = {}) {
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

  async function enrolled(
    handle: { admin: Pool; runtime: Runtime },
    input: { email?: string } = {},
  ) {
    const fixture = await seedAccount(handle.admin, input);
    const session = actor(handle.runtime);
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
    const verified = await session.post('/api/auth/factor', {
      code: generateSync({
        secret: enrollment.body.secret,
        epoch: await previousTotpEpoch(),
      }),
      method: 'totp',
    });
    expect(verified.status).toBe(201);
    return { ...fixture, session, secret: enrollment.body.secret as string };
  }
  type Account = Awaited<ReturnType<typeof enrolled>>;

  /** The session cookie an account's browser held before the backup. */
  const cookieOf = (account: { session: Actor }) =>
    (
      account.session.browser as unknown as {
        jar: {
          getCookies: (access: {
            domain: string;
            path: string;
            secure: boolean;
            script: boolean;
          }) => { name: string; value: string }[];
        };
      }
    ).jar
      .getCookies({
        domain: '127.0.0.1',
        path: '/',
        secure: false,
        script: false,
      })
      .map((item) => `${item.name}=${item.value}`)
      .join('; ');

  /** A fresh browser on the given runtime, signed in with the account's own factor. */
  async function signIn(
    handle: { runtime: Runtime },
    account: { email: string; secret: string },
  ) {
    const session = actor(handle.runtime);
    expect(
      (
        await session.post('/api/auth/password', {
          email: account.email,
          password,
        })
      ).status,
    ).toBe(201);
    // The enrollment code used the previous step; the current step is newer, so it
    // is not a replay.
    expect(
      (
        await session.post('/api/auth/factor', {
          code: generateSync({ secret: account.secret }),
          method: 'totp',
        })
      ).status,
    ).toBe(201);
    return session;
  }

  async function officerIn(
    handle: { admin: Pool; runtime: Runtime },
    actions: readonly string[],
  ) {
    const officer = await enrolled(handle);
    await seedSupportOfficer(handle.admin, { userId: officer.userId, actions });
    return officer;
  }
  const record = (officer: { session: Actor }, account: { email: string }) =>
    officer.session.post('/api/recovery/requests', {
      accountEmail: account.email,
      verificationMethod: 'TELEPHONE_CALLBACK',
      channel: 'REGISTRY_TELEPHONE',
    });
  async function completionToken(handle: { admin: Pool }, requestId: string) {
    const mail = (
      await handle.admin.query(
        `SELECT notification.token_id, notification.encrypted_secret, notification.secret_purpose
         FROM notification JOIN action_token token ON token.id = notification.token_id
         WHERE token.recovery_request_id = $1`,
        [requestId],
      )
    ).rows[0];
    if (!mail?.encrypted_secret)
      throw new Error('Expected a queued recovery secret');
    return decryptMail(
      mail.secret_purpose,
      mail.token_id,
      mail.encrypted_secret,
    );
  }
  const status = async (handle: { admin: Pool }, userId: string) =>
    (
      await handle.admin.query(
        'SELECT status::text AS status FROM user_account WHERE id = $1',
        [userId],
      )
    ).rows[0].status as string;
  const count = async (
    handle: { admin: Pool },
    sql: string,
    values: unknown[] = [],
  ) => (await handle.admin.query(sql, values)).rows[0].count as number;

  // --- the world at backup time ----------------------------------------------
  const world = {} as {
    student: Account;
    suspendee: Account;
    closee: Account;
    officer: Account;
    authority: Account;
    privileged: Account;
    recovering: Account;
    invitee: Awaited<ReturnType<typeof seedAccount>>;
    recoveringToken: string;
    privilegedRequestId: string;
    privacyRequestId: string;
    erasureRequestId: string;
    enrollmentId: string;
    teachingId: string;
    offeringId: string;
    point: Date;
  };

  beforeAll(async () => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable database required');
    const bootstrapUrl = new URL(process.env.MIGRATION_DATABASE_URL!);
    bootstrapUrl.username = 'aegis_bootstrap';
    bootstrapUrl.password = process.env.BOOTSTRAP_DB_PASSWORD ?? '';
    bootstrapUrl.pathname = '/postgres';
    bootstrap = new Pool({ connectionString: bootstrapUrl.toString(), max: 2 });
    s3 = await startFakeS3();

    source = await open();
    await source.admin.query('DELETE FROM identity_attempt');
    // Start this suite's off-host chain from nothing. An earlier suite in the same run
    // may have sealed a checkpoint whose audit rows retention has since reclaimed, and
    // a sealed batch must be regenerable, so the export would refuse to continue.
    await source.admin.query('TRUNCATE audit_export_batch');

    world.student = await enrolled(source);
    world.suspendee = await enrolled(source);
    world.closee = await enrolled(source);
    world.recovering = await enrolled(source);
    world.privileged = await enrolled(source);
    world.authority = await enrolled(source);
    await seedRecoveryAuthority(source.admin, {
      userId: world.authority.userId,
    });
    world.officer = await officerIn(source, [
      'recovery.record',
      'recovery.read',
      'account.suspend',
      'account.close',
    ]);
    world.invitee = await seedAccount(source.admin);
    await seedPrivilegedRole(source.admin, { userId: world.privileged.userId });

    // A pending independent approval, and a recovery link already issued, are both
    // in flight at the instant of the backup.
    const privileged = await record(world.officer, world.privileged);
    expect(privileged.body.status).toBe('PENDING_APPROVAL');
    world.privilegedRequestId = privileged.body.id;
    const recovering = await record(world.officer, world.recovering);
    expect(recovering.body.status).toBe('APPROVED');
    world.recoveringToken = await completionToken(source, recovering.body.id);
    world.privacyRequestId = randomUUID();
    await source.admin.query(
      `INSERT INTO privacy_request(id, subject_user_id, kind, verification_method, channel_reference,
         recorded_by, status, expires_at)
       VALUES ($1, $2, 'ACCESS', 'IN_PERSON', 'IN_PERSON_DESK', $3, 'PENDING_REVIEW', clock_timestamp() + interval '20 days')`,
      [world.privacyRequestId, world.student.userId, world.officer.userId],
    );
    // An erasure approved before the backup but not yet completed: a deletion
    // obligation the restore must not lose.
    world.erasureRequestId = randomUUID();
    await source.admin.query(
      `INSERT INTO privacy_request(id, subject_user_id, kind, verification_method, channel_reference,
         recorded_by, status, expires_at)
       VALUES ($1, $2, 'ERASURE', 'IN_PERSON', 'IN_PERSON_DESK', $3, 'PENDING_REVIEW', clock_timestamp() + interval '20 days')`,
      [world.erasureRequestId, world.closee.userId, world.officer.userId],
    );
    await source.admin.query(
      `UPDATE privacy_request SET status = 'APPROVED', reviewed_by = $2, decided_at = clock_timestamp(),
         outcome = 'profile-access-closed', version = 1 WHERE id = $1`,
      [world.erasureRequestId, world.authority.userId],
    );
    // The recovering account is in RECOVERY_HOLD already; a fresh account takes the
    // student role below so every case has an ordinary live session to lose.
    await source.admin.query(
      `INSERT INTO outbox_event(id, topic, dedupe_key, payload)
       VALUES (gen_random_uuid(), 'notification.deliver', $1, '{"notificationId":"00000000-0000-4000-8000-000000000001"}')`,
      [`restore-test:${suffix}`],
    );
    await source.admin.query(
      `INSERT INTO pgboss.job(name, data) VALUES ('notification.deliver', '{"notificationId":"00000000-0000-4000-8000-000000000001"}')`,
    );

    // Membership that a later withdrawal and revocation will end.
    // Only one university may exist; earlier suites may have created it.
    const university =
      ((
        await source.admin.query(
          "SELECT id FROM org_unit WHERE kind = 'UNIVERSITY'",
        )
      ).rows[0]?.id as string | undefined) ??
      (await seedOrgUnit(source.admin, {
        kind: 'UNIVERSITY',
        code: `U-${suffix.toUpperCase()}`,
        name: 'Synthetic University',
      }));
    const faculty = await seedOrgUnit(source.admin, {
      kind: 'FACULTY',
      parentId: university,
      code: `F-${suffix.toUpperCase()}`,
      name: 'Synthetic Faculty',
    });
    const department = await seedOrgUnit(source.admin, {
      kind: 'DEPARTMENT',
      parentId: faculty,
      code: `D-${suffix.toUpperCase()}`,
      name: 'Synthetic Department',
    });
    const term = await seedAcademicTerm(source.admin, {
      code: `T-${suffix.toUpperCase()}`,
      startsAt: new Date(Date.UTC(2027, 8, 1)),
      endsAt: new Date(Date.UTC(2027, 11, 20)),
    });
    const { offeringId } = await seedMembershipOffering(source.admin, {
      departmentId: department,
      termId: term,
      courseCode: `C-${suffix.toUpperCase()}`,
    });
    world.offeringId = offeringId;
    world.enrollmentId = randomUUID();
    world.teachingId = randomUUID();
    const person = async (userId: string) =>
      (
        await source.admin.query(
          'SELECT person_id FROM user_account WHERE id = $1',
          [userId],
        )
      ).rows[0].person_id as string;
    await source.admin.query(
      `INSERT INTO enrollment(id, relationship_id, offering_id, user_id, person_id, changed_by)
       VALUES ($1, gen_random_uuid(), $2, $3, $4, $5)`,
      [
        world.enrollmentId,
        offeringId,
        world.student.userId,
        await person(world.student.userId),
        world.officer.userId,
      ],
    );
    await source.admin.query(
      `INSERT INTO teaching_assignment(id, relationship_id, offering_id, user_id, person_id, duty, changed_by)
       VALUES ($1, gen_random_uuid(), $2, $3, $4, 'INSTRUCTOR', $5)`,
      [
        world.teachingId,
        offeringId,
        world.authority.userId,
        await person(world.authority.userId),
        world.officer.userId,
      ],
    );

    // Everything so far is off-host, then the "backup" is taken.
    await runAuditExport(source.worker, s3.store, keyring, {
      sleep: noSleep,
      maxBatches: 100_000,
    });
    world.point = new Date();
    await close(source);
    await cloneLive();
    source = await open();
    await source.admin.query('DELETE FROM identity_attempt');

    // Production carries on: four audited decisions the backup has never heard of.
    // The officer's session is still valid on the source, which is still live.
    const officerNow = await signIn(source, world.officer);
    const suspended = await officerNow.post('/api/accounts/lifecycle/suspend', {
      accountEmail: world.suspendee.email,
      reason: 'SECURITY_INCIDENT',
      expectedStatus: 'ACTIVE',
    });
    expect(suspended.status).toBe(201);
    const closed = await officerNow.post('/api/accounts/lifecycle/close', {
      accountEmail: world.closee.email,
      reason: 'STUDENT_WITHDRAWAL',
      expectedStatus: 'ACTIVE',
    });
    expect(closed.status).toBe(201);
    await source.admin.query(
      "UPDATE enrollment SET status = 'WITHDRAWN' WHERE id = $1",
      [world.enrollmentId],
    );
    await source.admin.query(
      'UPDATE teaching_assignment SET revoked_at = clock_timestamp() WHERE id = $1',
      [world.teachingId],
    );
    for (const [action, target] of [
      ['enrollment.withdrawn', world.enrollmentId],
      ['teaching.revoked', world.teachingId],
    ] as const)
      await source.admin.query(
        `INSERT INTO audit_event(id, action, actor_id, target_id, correlation_id, outcome)
         VALUES (gen_random_uuid(), $1, $2, $3, gen_random_uuid(), 'success')`,
        [action, world.officer.userId, target],
      );
    await runAuditExport(source.worker, s3.store, keyring, {
      sleep: noSleep,
      maxBatches: 100_000,
    });
    await close(source);

    // The clean host: the backup copy answers to the application's database name.
    await swap('aegis_local', names.backup, names.parked);
    swapped = true;
    restored = await open();
    await restored.admin.query('DELETE FROM identity_attempt');
    parked = {
      admin: new Pool({
        connectionString: urlFor('MIGRATION_DATABASE_URL', names.parked),
      }),
      worker: new Pool({
        connectionString: urlFor('WORKER_DATABASE_URL', names.parked),
      }),
    };
  }, 240_000);

  afterAll(async () => {
    if (restored) await close(restored).catch(() => undefined);
    if (parked)
      await Promise.all([parked.admin.end(), parked.worker.end()]).catch(
        () => undefined,
      );
    await s3?.close();
    if (bootstrap) {
      // Put the live database back under its own name, then drop the restored copy.
      if (swapped) {
        await swap('aegis_local', names.parked, names.backup);
        swapped = false;
      }
      await bootstrap.query(
        `DROP DATABASE IF EXISTS ${names.backup} WITH (FORCE)`,
      );
      await bootstrap.query(
        `DROP DATABASE IF EXISTS ${names.parked} WITH (FORCE)`,
      );
      await bootstrap.end();
    }
    // The live database now holds this suite's checkpoints; other suites expect none.
    const cleanup = new Pool({
      connectionString: process.env.MIGRATION_DATABASE_URL,
    });
    await cleanup
      .query('TRUNCATE audit_export_batch')
      .finally(() => cleanup.end());
  }, 60_000);

  // --- the restored copy, before the hold -------------------------------------
  const run: { id: string; report?: ReconciliationReport; digest?: string } = {
    id: '',
  };
  const counts = async () =>
    (
      await restored.admin.query(`SELECT
        (SELECT count(*)::int FROM person) AS persons,
        (SELECT count(*)::int FROM user_account) AS accounts,
        (SELECT count(*)::int FROM role_assignment) AS assignments,
        (SELECT count(*)::int FROM enrollment) AS enrollments,
        (SELECT count(*)::int FROM audit_event WHERE action NOT LIKE 'restore.%') AS audit`)
    ).rows[0] as Record<string, number>;

  it('shows what a naive restore would resurrect: live sessions, factors and links', async () => {
    // The restored copy still honours the browser credentials of the backup.
    const old = request.agent(restored.runtime.application.getHttpServer());
    // The session cookie is signed with the same session key, and the session row
    // came across in the copy, so replaying the source's cookie is the old-browser
    // case. Take the cookie from the source student's agent.
    const cookie = cookieOf(world.student);
    expect(cookie).not.toBe('');
    expect((await old.get('/api/learning').set('cookie', cookie)).status).toBe(
      200,
    );
    expect(
      await count(restored, 'SELECT count(*)::int AS count FROM totp_factor'),
    ).toBeGreaterThan(5);
    expect(await status(restored, world.suspendee.userId)).toBe('ACTIVE');
    expect(await status(restored, world.closee.userId)).toBe('ACTIVE');
  });

  it('holds the restored system: every credential, token, factor, session and queued secret ends', async () => {
    const before = await counts();
    run.id = await recordRestore(restored.admin, {
      snapshotId: 'deadbeefcafe',
      consistencyPoint: world.point,
      operatorName: 'Operator One',
      syntheticOnly: true,
    });
    // Recorded but not yet held: the check must see the restored credentials.
    const unheld = await heldStateFindings(restored.admin);
    expect(unheld.ok).toBe(false);
    expect(unheld.findings).toEqual(
      expect.arrayContaining([
        'activeWithoutRelease',
        'restoredPasswords',
        'restoredFactors',
        'restoredWithoutHold',
      ]),
    );
    const summary = await holdRestoredSystem(restored.admin, run.id);
    expect(await heldStateFindings(restored.admin)).toMatchObject({
      ok: true,
      findings: [],
    });
    expect(summary.heldAccounts).toBeGreaterThanOrEqual(8);
    expect(summary.totpFactors).toBeGreaterThanOrEqual(6);
    expect(summary.sessions).toBeGreaterThanOrEqual(1);
    expect(summary.queuedNotifications).toBeGreaterThanOrEqual(1);
    expect(summary.outboxCancelled).toBeGreaterThanOrEqual(1);
    expect(summary.queueJobsRemoved).toBeGreaterThanOrEqual(1);
    expect(summary.openRecoveryRequests).toBeGreaterThanOrEqual(2);

    const q = (sql: string) => count(restored, sql);
    expect(await q('SELECT count(*)::int AS count FROM session')).toBe(0);
    expect(await q('SELECT count(*)::int AS count FROM totp_factor')).toBe(0);
    expect(await q('SELECT count(*)::int AS count FROM recovery_code')).toBe(0);
    expect(
      await q(
        'SELECT count(*)::int AS count FROM action_token WHERE consumed_at IS NULL',
      ),
    ).toBe(0);
    expect(
      await q(
        'SELECT count(*)::int AS count FROM mfa_challenge WHERE revoked_at IS NULL',
      ),
    ).toBe(0);
    expect(
      await q(
        "SELECT count(*)::int AS count FROM notification WHERE status = 'queued' OR encrypted_secret IS NOT NULL",
      ),
    ).toBe(0);
    expect(
      await q(
        "SELECT count(*)::int AS count FROM outbox_event WHERE dispatched_at IS NULL AND topic = 'notification.deliver'",
      ),
    ).toBe(0);
    expect(
      await q(
        "SELECT count(*)::int AS count FROM pgboss.job WHERE name = 'notification.deliver' AND state IN ('created','retry','active')",
      ),
    ).toBe(0);
    expect(
      await q(
        "SELECT count(*)::int AS count FROM user_account WHERE status = 'ACTIVE'",
      ),
    ).toBe(0);
    expect(
      await q(
        "SELECT count(*)::int AS count FROM user_account WHERE status <> 'CLOSED' AND password_hash IS NOT NULL",
      ),
    ).toBe(0);
    expect(
      await q(
        'SELECT count(*)::int AS count FROM restore_hold WHERE released_at IS NULL',
      ),
    ).toBe(summary.heldAccounts);
    // Closure, not deletion: no person, account, assignment, enrollment or audit row went.
    expect(await counts()).toMatchObject({ ...before, audit: before.audit });
  });

  it('refuses old browser credentials, old passwords, old links and old approvals', async () => {
    const cookie = cookieOf(world.student);
    const old = request.agent(restored.runtime.application.getHttpServer());
    expect((await old.get('/api/learning').set('cookie', cookie)).status).toBe(
      403,
    );
    expect(
      (await old.get('/api/auth/session').set('cookie', cookie)).body.status,
    ).not.toBe('authenticated');

    // The old password no longer opens a challenge, and no factor remains to answer it.
    const login = actor(restored.runtime);
    expect(
      (
        await login.post('/api/auth/password', {
          email: world.student.email,
          password,
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);

    // The recovery link issued before the backup, and the invitation, are dead.
    expect(
      (
        await actor(restored.runtime).post('/api/recovery/complete', {
          token: world.recoveringToken,
          password: replacement,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await actor(restored.runtime).post('/api/activation', {
          token: world.invitee.token,
          password,
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
  });

  it('ends a recovery pending at the backup, and makes other pending approvals undecidable but rejectable', async () => {
    // The recovery request open at the backup is expired, and can no longer be approved.
    expect(
      (
        await restored.admin.query(
          'SELECT status FROM recovery_request WHERE id = $1',
          [world.privilegedRequestId],
        )
      ).rows[0].status,
    ).toBe('EXPIRED');
    await expect(
      restored.admin.query(
        `UPDATE recovery_request SET status = 'APPROVED', approved_by = $2, decided_at = clock_timestamp(), version = 1 WHERE id = $1`,
        [world.privilegedRequestId, world.authority.userId],
      ),
    ).rejects.toThrow(/already closed/);

    // A privacy request pending at the backup keeps its row, but approving it is refused...
    const decide = (status: 'APPROVED' | 'REJECTED') =>
      restored.admin.query(
        status === 'APPROVED'
          ? `UPDATE privacy_request SET status = 'APPROVED', reviewed_by = $2, decided_at = clock_timestamp(),
               outcome = 'access-disclosed', version = 1 WHERE id = $1`
          : `UPDATE privacy_request SET status = 'REJECTED', reviewed_by = $2, decided_at = clock_timestamp(),
               version = 1 WHERE id = $1`,
        [world.privacyRequestId, world.authority.userId],
      );
    await expect(decide('APPROVED')).rejects.toThrow(
      /recorded before a restore cannot be decided/,
    );
    expect(
      (
        await restored.admin.query(
          'SELECT status FROM privacy_request WHERE id = $1',
          [world.privacyRequestId],
        )
      ).rows[0].status,
    ).toBe('PENDING_REVIEW');
    // ...while rejecting it, which frees the subject's slot for a new request, is allowed.
    await decide('REJECTED');
    expect(
      (
        await restored.admin.query(
          'SELECT status FROM privacy_request WHERE id = $1',
          [world.privacyRequestId],
        )
      ).rows[0].status,
    ).toBe('REJECTED');
  });

  it('refuses a hold for a restore that was never recorded', async () => {
    await expect(
      holdRestoredSystem(restored.admin, randomUUID()),
    ).rejects.toThrow(/No open restore/);
  });

  // --- reconciliation --------------------------------------------------------
  it('replays post-backup revocations from the verified off-host chain, and only those', async () => {
    const offHost = await readOffHostEvents(restored.admin, s3.store, keyring);
    expect(offHost.batches).toBeGreaterThanOrEqual(2);
    const report = await reconcileRevocations(restored.admin, {
      restoreId: run.id,
      snapshotId: 'deadbeefcafe',
      consistencyPoint: world.point,
      offHost,
    });
    expect(report.applied).toEqual({
      suspend: 1,
      close: 1,
      withdraw: 1,
      'revoke-teaching': 1,
      shred: 0,
    });
    expect(report.unresolved).toBe(0);
    expect(report.unmapped).toEqual({});
    expect(await status(restored, world.suspendee.userId)).toBe('SUSPENDED');
    expect(await status(restored, world.closee.userId)).toBe('CLOSED');
    expect(
      (
        await restored.admin.query(
          'SELECT status FROM enrollment WHERE id = $1',
          [world.enrollmentId],
        )
      ).rows[0].status,
    ).toBe('WITHDRAWN');
    expect(
      (
        await restored.admin.query(
          'SELECT revoked_at FROM teaching_assignment WHERE id = $1',
          [world.teachingId],
        )
      ).rows[0].revoked_at,
    ).not.toBeNull();
    // An account nobody revoked is untouched by the replay.
    expect(await status(restored, world.student.userId)).toBe('RECOVERY_HOLD');
    assertConfirmable(report);
    run.report = report;
  });

  it('lets an erasure approved before the backup still be completed, once its account is closed', async () => {
    // The replay closed the subject; completion is the safe direction and stays possible.
    await restored.admin.query(
      `UPDATE privacy_request SET status = 'COMPLETED', completed_at = clock_timestamp(), version = 2
       WHERE id = $1`,
      [world.erasureRequestId],
    );
    expect(
      (
        await restored.admin.query(
          'SELECT status FROM privacy_request WHERE id = $1',
          [world.erasureRequestId],
        )
      ).rows[0].status,
    ).toBe('COMPLETED');
  });

  it('is idempotent: a second replay changes nothing and applies nothing', async () => {
    const offHost = await readOffHostEvents(restored.admin, s3.store, keyring);
    const again = await reconcileRevocations(restored.admin, {
      restoreId: run.id,
      snapshotId: 'deadbeefcafe',
      consistencyPoint: world.point,
      offHost,
    });
    expect(again.applied).toEqual({
      suspend: 0,
      close: 0,
      withdraw: 0,
      'revoke-teaching': 0,
      shred: 0,
    });
    expect(again.alreadyApplied).toBeGreaterThanOrEqual(4);
  });

  it('refuses an off-host chain that was altered, truncated or made unreadable', async () => {
    const keys = [...s3.objects.keys()]
      .filter((key) => key.includes('/batches/'))
      .sort();
    const first = keys[0]!;
    const original = s3.objects.get(first)!;
    const flipped = Buffer.from(original);
    flipped[flipped.length - 3] = flipped[flipped.length - 3]! ^ 1;
    s3.objects.set(first, flipped);
    await expect(
      readOffHostEvents(restored.admin, s3.store, keyring),
    ).rejects.toMatchObject({
      code: 'off-host-chain-invalid',
    });
    s3.objects.set(first, original);

    // A removed *first* checkpoint is a different failure: the restored copy knows it.
    const checkpoint = first
      .replace('/batches/', '/checkpoints/')
      .replace('.jsonl', '.json');
    const held = s3.objects.get(checkpoint)!;
    s3.objects.delete(checkpoint);
    await expect(
      readOffHostEvents(restored.admin, s3.store, keyring),
    ).rejects.toBeInstanceOf(RestoreError);
    s3.objects.set(checkpoint, held);

    // The wrong key cannot validate a chain it did not seal.
    const other = parseKeyring({
      formatVersion: 1,
      keys: [
        {
          purpose: 'audit-checkpoint',
          version: 1,
          id: 'audit-checkpoint-restore-test',
          material: 'b1'.repeat(32),
        },
      ],
    });
    await expect(
      readOffHostEvents(restored.admin, s3.store, other),
    ).rejects.toMatchObject({
      code: 'off-host-chain-invalid',
    });
    await expect(
      readOffHostEvents(restored.admin, s3.store, keyring),
    ).resolves.toBeDefined();
  });

  it('reports open obligations and refuses to let anyone confirm them', async () => {
    await parked.admin.query(
      `INSERT INTO audit_event(id, action, target_id, correlation_id, outcome)
       VALUES (gen_random_uuid(), 'privacy.completed', gen_random_uuid(), gen_random_uuid(), 'ERASURE'),
              (gen_random_uuid(), 'invitation.revoked', gen_random_uuid(), gen_random_uuid(), 'success')`,
    );
    await runAuditExport(parked.worker, s3.store, keyring, {
      sleep: noSleep,
      maxBatches: 100_000,
    });
    const second = await recordRestore(restored.admin, {
      snapshotId: 'bbbbbbbbbbbb',
      consistencyPoint: world.point,
      operatorName: 'Operator One',
      syntheticOnly: true,
    });
    const report = await reconcileRevocations(restored.admin, {
      restoreId: second,
      snapshotId: 'bbbbbbbbbbbb',
      consistencyPoint: world.point,
      offHost: await readOffHostEvents(restored.admin, s3.store, keyring),
    });
    expect(report.unresolved).toBe(1);
    expect(report.unmapped).toEqual({ 'invitation.revoked': 1 });
    expect(() => assertConfirmable(report)).toThrow(RestoreError);
    // The first restore's report, sealed before these events existed, stays clean.
    expect(() => assertConfirmable(run.report!)).not.toThrow();

    // The refusal does not depend on the caller: once sealed, the database itself
    // will not record a confirmation for a report with open obligations.
    const digest = await sealReport(restored.admin, report);
    await expect(
      restored.admin.query('SELECT restore_confirm($1::uuid, $2, $3, $4)', [
        second,
        'Independent Confirmer',
        digest,
        'e'.repeat(64),
      ]),
    ).rejects.toThrow(/no open obligations/);
    const bytes = Buffer.from(
      JSON.stringify({
        restoreId: second,
        reportSha256: digest,
        confirmerName: 'Independent Confirmer',
        attestation: 'current-access-reconciled',
        syntheticOnly: true,
        issuedAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }),
    );
    await expect(
      confirmRestore(restored.admin, {
        restoreId: second,
        manifest: bytes,
        signature: sign(null, bytes, pair.privateKey),
        trustedPublicKey: pair.publicKey
          .export({ type: 'spki', format: 'pem' })
          .toString(),
      }),
    ).rejects.toMatchObject({ code: 'unresolved-obligations' });
    // A sealed report is final: replaying again would change what the digest covers.
    await expect(
      reconcileRevocations(restored.admin, {
        restoreId: second,
        snapshotId: 'bbbbbbbbbbbb',
        consistencyPoint: world.point,
        offHost: await readOffHostEvents(restored.admin, s3.store, keyring),
      }),
    ).rejects.toMatchObject({ detail: ['already-sealed'] });
  });

  it('refuses an empty off-host store, and an export that stops before the backup', async () => {
    const empty = await startFakeS3();
    try {
      await expect(
        readOffHostEvents(restored.admin, empty.store, keyring),
      ).rejects.toMatchObject({
        code: 'off-host-empty',
      });
    } finally {
      await empty.close();
    }
    await expect(
      readOffHostEvents(restored.admin, s3.store, keyring, undefined, {
        consistencyPoint: new Date(Date.now() + 30 * 86_400_000),
      }),
    ).rejects.toMatchObject({ code: 'off-host-behind-restore' });
  });

  // --- independent confirmation ---------------------------------------------------
  const pair = generateKeyPairSync('ed25519');
  const trusted = pair.publicKey
    .export({ type: 'spki', format: 'pem' })
    .toString();
  const manifest = (
    overrides: Record<string, unknown> = {},
    now = Date.now(),
  ) =>
    Buffer.from(
      JSON.stringify({
        restoreId: run.id,
        reportSha256: run.digest,
        confirmerName: 'Independent Confirmer',
        attestation: 'current-access-reconciled',
        syntheticOnly: true,
        issuedAt: new Date(now - 60_000).toISOString(),
        expiresAt: new Date(now + 600_000).toISOString(),
        ...overrides,
      }),
    );
  const signed = (bytes: Buffer, key = pair.privateKey) =>
    sign(null, bytes, key);
  const confirm = (
    bytes: Buffer,
    signature = signed(bytes),
    publicKey = trusted,
    id = run.id,
  ) =>
    confirmRestore(restored.admin, {
      restoreId: id,
      manifest: bytes,
      signature,
      trustedPublicKey: publicKey,
    });

  it('does not let a restore be confirmed before its report is sealed', async () => {
    await expect(
      confirm(manifest({ reportSha256: 'a'.repeat(64) })),
    ).rejects.toMatchObject({ code: 'not-sealed' });
    run.digest = await sealReport(restored.admin, run.report!);
    expect(run.digest).toBe(reportDigest(run.report!));
    await expect(sealReport(restored.admin, run.report!)).rejects.toThrow(
      /already sealed/,
    );
  });

  it('keeps every account held while a restore is unconfirmed or confirmed badly', async () => {
    const officer = await enrolled(restored);
    await seedSupportOfficer(restored.admin, {
      userId: officer.userId,
      actions: ['recovery.record', 'recovery.read'],
    });
    const attempt = await record(officer, world.student);
    expect(attempt.status).toBe(409);
    expect(await status(restored, world.student.userId)).toBe('RECOVERY_HOLD');
    // Even a direct activation is refused by the database, whatever the service does.
    await expect(
      restored.admin.query(
        "UPDATE user_account SET status = 'ACTIVE' WHERE id = $1",
        [world.student.userId],
      ),
    ).rejects.toThrow(/held until current access is reconciled/);

    const stranger = generateKeyPairSync('ed25519');
    const base = manifest();
    await expect(
      confirm(base, signed(base, stranger.privateKey)),
    ).rejects.toMatchObject({ detail: ['signature'] });
    const tampered = Buffer.from(base);
    tampered[tampered.length - 5] = tampered[tampered.length - 5]! ^ 1;
    await expect(confirm(tampered, signed(base))).rejects.toMatchObject({
      detail: ['signature'],
    });
    for (const [overrides, reason] of [
      [{ confirmerName: ' operator one ' }, 'same-person-as-operator'],
      [{ reportSha256: 'f'.repeat(64) }, 'report'],
      [{ restoreId: randomUUID() }, 'restore'],
      [{ syntheticOnly: false }, 'synthetic-flag'],
      [{ expiresAt: new Date(Date.now() - 1000).toISOString() }, 'window'],
      [{ expiresAt: new Date(Date.now() + 7_200_000).toISOString() }, 'window'],
    ] as const) {
      const bytes = manifest(overrides);
      await expect(confirm(bytes)).rejects.toMatchObject({
        code: 'confirmation-invalid',
        detail: expect.arrayContaining([reason]),
      });
    }
    expect(
      (
        await restored.admin.query(
          'SELECT reconciled_at FROM restore_run WHERE id = $1',
          [run.id],
        )
      ).rows[0].reconciled_at,
    ).toBeNull();
    expect(await status(restored, world.student.userId)).toBe('RECOVERY_HOLD');
  });

  it('holds a real restore: no real independent authority is established, so it cannot be confirmed', async () => {
    const real = await recordRestore(restored.admin, {
      snapshotId: 'cccccccccccc',
      consistencyPoint: world.point,
      operatorName: 'Operator One',
      syntheticOnly: false,
    });
    const digest = await sealReport(restored.admin, {
      ...run.report!,
      restoreId: real,
    });
    const bytes = manifest({ restoreId: real, reportSha256: digest });
    await expect(
      confirm(bytes, signed(bytes), trusted, real),
    ).rejects.toMatchObject({ code: 'real-authority-held' });
  });

  it('records the independent confirmation once, with an audit row', async () => {
    const bytes = manifest();
    const result = await confirm(bytes);
    expect(result.confirmationSha256).toBe(
      createHash('sha256').update(bytes).digest('hex'),
    );
    const stored = (
      await restored.admin.query(
        'SELECT reconciled_at, confirmer_name FROM restore_run WHERE id = $1',
        [run.id],
      )
    ).rows[0];
    expect(stored.confirmer_name).toBe('Independent Confirmer');
    expect(stored.reconciled_at).not.toBeNull();
    await expect(confirm(manifest())).rejects.toMatchObject({
      detail: ['already-confirmed'],
    });
    expect(
      await count(
        restored,
        "SELECT count(*)::int AS count FROM audit_event WHERE action IN ('restore.held','restore.reconciled')",
      ),
    ).toBeGreaterThanOrEqual(2);
  });

  // --- release through the ordinary recovery path ------------------------------------
  it('releases an ordinary account only through known-person verification, a fresh password and a fresh second factor', async () => {
    // Recovery staff of a restored system come from a post-restore ceremony: the
    // restored officer and authority accounts are held like everyone else.
    const officer = await enrolled(restored);
    await seedSupportOfficer(restored.admin, {
      userId: officer.userId,
      actions: ['recovery.record', 'recovery.read'],
    });
    const oldOfficer = request.agent(
      restored.runtime.application.getHttpServer(),
    );
    expect(cookieOf(world.officer)).not.toBe('');
    expect([401, 403]).toContain(
      (
        await oldOfficer
          .get('/api/recovery/requests')
          .set('cookie', cookieOf(world.officer))
      ).status,
    );

    const created = await record(officer, world.student);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      status: 'APPROVED',
      privileged: false,
    });
    expect(await status(restored, world.student.userId)).toBe('RECOVERY_HOLD');
    expect(
      await count(
        restored,
        'SELECT count(*)::int AS count FROM restore_hold WHERE user_id = $1 AND released_at IS NOT NULL',
        [world.student.userId],
      ),
    ).toBe(1);

    const resumed = actor(restored.runtime);
    const token = await completionToken(restored, created.body.id);
    expect(
      (
        await resumed.post('/api/recovery/complete', {
          token,
          password: replacement,
        })
      ).status,
    ).toBe(201);
    // Still restricted: a password alone gives no ordinary access.
    expect((await resumed.browser.get('/api/learning')).status).toBe(403);
    const enrollment = await resumed.post('/api/auth/enrollment');
    expect(enrollment.status).toBe(201);
    const factor = await resumed.post('/api/auth/factor', {
      code: generateSync({
        secret: enrollment.body.secret,
        epoch: await previousTotpEpoch(),
      }),
      method: 'totp',
    });
    expect(factor.status).toBe(201);
    expect(await status(restored, world.student.userId)).toBe('ACTIVE');
    expect((await resumed.browser.get('/api/learning')).status).toBe(200);
    // The old password and old factor do not work: this is a fresh credential.
    expect(
      (
        await actor(restored.runtime).post('/api/auth/password', {
          email: world.student.email,
          password,
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
  });

  it('keeps a privileged account held without independent approval, and refuses a request the backup left pending', async () => {
    const officer = await enrolled(restored);
    await seedSupportOfficer(restored.admin, {
      userId: officer.userId,
      actions: ['recovery.record', 'recovery.read'],
    });
    // Only the officer exists post-restore: no independent approver is eligible.
    const held = await record(officer, world.privileged);
    expect(held.status).toBe(201);
    expect(held.body).toMatchObject({ status: 'HELD', privileged: true });
    expect(
      await count(
        restored,
        'SELECT count(*)::int AS count FROM restore_hold WHERE user_id = $1 AND released_at IS NULL',
        [world.privileged.userId],
      ),
    ).toBe(1);
    expect(await status(restored, world.privileged.userId)).toBe(
      'RECOVERY_HOLD',
    );

    // With an independent, post-restore authority the request becomes decidable, and
    // the old pending request from the backup is still inert.
    const authority = await enrolled(restored);
    await seedRecoveryAuthority(restored.admin, { userId: authority.userId });
    await restored.admin.query(
      "UPDATE recovery_request SET status = 'REJECTED', approved_by = $2, decided_at = clock_timestamp(), version = 1 WHERE id = $1",
      [held.body.id, authority.userId],
    );
    const again = await record(officer, world.privileged);
    expect(again.body).toMatchObject({
      status: 'PENDING_APPROVAL',
      privileged: true,
    });
    const decided = await authority.session.post(
      `/api/recovery/requests/${again.body.id}/decision`,
      {
        decision: 'APPROVE',
        expectedStatus: 'PENDING_APPROVAL',
        expectedVersion: again.body.version,
      },
    );
    expect(decided.status).toBe(201);
    expect(
      await count(
        restored,
        'SELECT count(*)::int AS count FROM restore_hold WHERE user_id = $1 AND released_at IS NOT NULL',
        [world.privileged.userId],
      ),
    ).toBe(1);
  });

  it('keeps suspended and closed accounts out of the recovery path entirely', async () => {
    const officer = await enrolled(restored);
    await seedSupportOfficer(restored.admin, {
      userId: officer.userId,
      actions: ['recovery.record', 'recovery.read'],
    });
    // Suspension and closure are refused as a conflict or a uniform denial.
    expect([403, 409]).toContain(
      (await record(officer, world.suspendee)).status,
    );
    expect([403, 409]).toContain((await record(officer, world.closee)).status);
    expect(await status(restored, world.suspendee.userId)).toBe('SUSPENDED');
    expect(await status(restored, world.closee.userId)).toBe('CLOSED');
  });

  // --- consistency of what was restored ----------------------------------------------------
  describe('accepted files and academic state', () => {
    let directory: string;
    const keyFor = () => randomBytes(24).toString('hex');
    const bytes = randomBytes(300);
    const hash = (value: Buffer) =>
      createHash('sha256').update(value).digest('hex');
    let key: string;
    beforeAll(async () => {
      directory = mkdtempSync(join(tmpdir(), 'aegis-restore-files-'));
      key = keyFor();
      writeFileSync(join(directory, key), bytes);
      await restored.admin.query(
        `INSERT INTO private_file(id, offering_id, owner_person_id, status, storage_key, original_filename,
           byte_size, content_sha256, scanned_at, scan_signature, scan_engine)
         VALUES ($1, $2, $3, 'CLEAN', $4, 'synthetic.pdf', $5, $6, clock_timestamp(), 'OK', 'synthetic-engine')`,
        [
          randomUUID(),
          world.offeringId,
          (
            await restored.admin.query(
              'SELECT person_id FROM user_account WHERE id = $1',
              [world.student.userId],
            )
          ).rows[0].person_id,
          key,
          bytes.length,
          hash(bytes),
        ],
      );
    });
    afterAll(() => rmSync(directory, { recursive: true, force: true }));

    // Other suites share this database and may have left accepted receipts of their
    // own, whose bytes are not in this directory; the assertions are about this
    // suite's receipt, and `ok` is the conjunction over every receipt present.
    const mine = (list: string[]) => list.filter((item) => item === key);

    it('accepts a file that matches its restored receipt exactly', async () => {
      const result = await checkRestoredConsistency(restored.admin, directory);
      expect(mine(result.missing)).toEqual([]);
      expect(mine(result.hashMismatches)).toEqual([]);
      expect(result.unexpected).toEqual([]);
      // `ok` is also false for another suite's orphaned membership rows, which
      // this suite neither creates nor asserts on (#31: order-dependent).
      expect(result.ok).toBe(
        result.missing.length === 0 && result.orphanedMemberships === 0,
      );
      expect(result.attemptsWithoutAcceptedFile).toBe(0);
      expect(result.revisionGaps).toBe(0);
    });
    it('rejects a missing, altered or extra file', async () => {
      writeFileSync(join(directory, 'f'.repeat(48)), 'extra');
      const extra = await checkRestoredConsistency(restored.admin, directory);
      expect(extra.unexpected).toEqual(['f'.repeat(48)]);
      expect(extra.ok).toBe(false);
      unlinkSync(join(directory, 'f'.repeat(48)));
      writeFileSync(
        join(directory, key),
        Buffer.concat([bytes, Buffer.from('x')]),
      );
      const altered = await checkRestoredConsistency(restored.admin, directory);
      expect(altered.hashMismatches).toEqual([key]);
      expect(altered.ok).toBe(false);
      unlinkSync(join(directory, key));
      const missing = await checkRestoredConsistency(restored.admin, directory);
      expect(mine(missing.missing)).toEqual([key]);
      expect(missing.ok).toBe(false);
      writeFileSync(join(directory, key), bytes);
    });
  });

  it('refuses a second hold of the same restore, and exactly one of two simultaneous holds', async () => {
    await expect(holdRestoredSystem(restored.admin, run.id)).rejects.toThrow(
      /already held|No open restore/,
    );
    const a = await recordRestore(restored.admin, {
      snapshotId: 'aaaaaaaaaaaa',
      consistencyPoint: world.point,
      operatorName: 'Operator One',
      syntheticOnly: true,
    });
    const results = await Promise.allSettled([
      holdRestoredSystem(restored.admin, a),
      holdRestoredSystem(restored.admin, a),
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    // A later restore holds the same accounts again, and those holds are independent
    // of the first restore's (released) ones.
    expect(
      await count(
        restored,
        'SELECT count(DISTINCT run_id)::int AS count FROM restore_hold',
      ),
    ).toBe(2);
  });

  it('keeps the held-state check quiet about accounts created after the restore', async () => {
    // Post-restore staff and the released account are legitimate and must not trip it.
    expect(await heldStateFindings(restored.admin)).toMatchObject({
      ok: true,
      findings: [],
    });
  });

  it('applies retention obligations to the restored copy', async () => {
    const summary = await sweepRetention(restored.admin);
    expect(summary.batchId).toBeTruthy();
    // The hold already ended every action token and session, so nothing restored
    // outlives its own period.
    expect(
      await count(restored, 'SELECT count(*)::int AS count FROM session'),
    ).toBeLessThanOrEqual(5);
  });
});
