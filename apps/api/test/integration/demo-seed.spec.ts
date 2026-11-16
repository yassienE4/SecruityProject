import 'reflect-metadata';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import request from 'supertest';
import { generateSync } from 'otplib';
import { seedDemo, type DemoAccount } from '../../scripts/demo-seed';
import { createApplication } from '../../src/create-app';
import { readEnvironment } from '../../src/environment';

describe('Simpsons University demo command against real PostgreSQL', () => {
  const credentialsFile = `demo-credentials-integration-${randomUUID()}.json`;
  const path = resolve(__dirname, '../../../../.local', credentialsFile);
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let accounts: DemoAccount[];
  let admin: Pool;
  const actors = new Map<string, Awaited<ReturnType<typeof authenticate>>>();

  beforeAll(() => {
    const environment = readEnvironment();
    if (
      environment.NODE_ENV !== 'test' ||
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      new URL(environment.MIGRATION_DATABASE_URL).port !== '55433'
    )
      throw new Error('Dedicated disposable PostgreSQL required.');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
  });

  afterAll(async () => {
    await runtime?.close();
    await admin?.end();
    rmSync(path, { force: true });
  });

  it('requires explicit synthetic local mode and refuses production flags and paths outside the ignored credential directory', async () => {
    const original = {
      APP_MODE: process.env.APP_MODE,
      NODE_ENV: process.env.NODE_ENV,
      AEGIS_SYNTHETIC_DEMO: process.env.AEGIS_SYNTHETIC_DEMO,
    };
    try {
      process.env.AEGIS_SYNTHETIC_DEMO = '0';
      await expect(seedDemo({ credentialsFile })).rejects.toThrow(
        'explicit local synthetic mode',
      );
      process.env.AEGIS_SYNTHETIC_DEMO = '1';
      process.env.NODE_ENV = 'production';
      await expect(seedDemo({ credentialsFile })).rejects.toThrow(
        'explicit local synthetic mode',
      );
      process.env.NODE_ENV = 'test';
      process.env.APP_MODE = 'production';
      await expect(seedDemo({ credentialsFile })).rejects.toThrow(
        'explicit local synthetic mode',
      );
      process.env.APP_MODE = 'local';
      await expect(
        seedDemo({ credentialsFile: '../unsafe.json' }),
      ).rejects.toThrow('Invalid local credential filename');
    } finally {
      Object.assign(process.env, original);
    }
  });

  it('rolls back a generated identity when mandatory audit fails and leaves an owner-only incomplete credential checkpoint', async () => {
    await admin.query(
      `CREATE FUNCTION issue37_fail_demo_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='demo.synthetic-identity.bootstrapped' THEN RAISE EXCEPTION 'mandatory demo audit failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER issue37_fail_demo_audit BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION issue37_fail_demo_audit()`,
    );
    try {
      await expect(seedDemo({ credentialsFile })).rejects.toThrow(
        'mandatory demo audit failure',
      );
      const count = await admin.query(
        "SELECT count(*)::int AS count FROM user_account WHERE email_canonical LIKE 'simpsons-%@example.invalid'",
      );
      expect(count.rows[0].count).toBe(0);
      const checkpoint = JSON.parse(readFileSync(path, 'utf8'));
      expect(checkpoint.status).toBe('incomplete');
      expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      await admin.query(
        'DROP TRIGGER issue37_fail_demo_audit ON audit_event; DROP FUNCTION issue37_fail_demo_audit()',
      );
      rmSync(path, { force: true });
    }
  });

  it('creates 500 synthetic accounts with generated credentials in an owner-only local file', async () => {
    const attempts = await Promise.allSettled([
      seedDemo({ credentialsFile }),
      seedDemo({ credentialsFile }),
    ]);
    expect(
      attempts.map((attempt) =>
        attempt.status === 'fulfilled'
          ? 'complete'
          : `rejected: ${attempt.reason instanceof Error ? attempt.reason.message : 'unknown seed failure'}`,
      ),
    ).toContain('complete');
    expect(
      attempts.filter((attempt) => attempt.status === 'fulfilled').length,
    ).toBe(1);
    expect(
      attempts.filter((attempt) => attempt.status === 'rejected').length,
    ).toBe(1);
    const demo = JSON.parse(readFileSync(path, 'utf8'));
    accounts = demo.accounts;
    expect(demo.accounts.length).toBe(500);
    expect(
      demo.accounts.every((account: { email: string }) =>
        account.email.endsWith('@example.invalid'),
      ),
    ).toBe(true);
    expect(demo.status).toBe('complete');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    execFileSync('git', ['check-ignore', '--quiet', path]);
    const persisted = await admin.query(
      "SELECT count(*)::int AS count, count(DISTINCT password_hash)::int AS unique_hashes FROM user_account WHERE email_canonical LIKE 'simpsons-%@example.invalid' AND status='ACTIVE' AND password_hash LIKE '$argon2id$%'",
    );
    expect(persisted.rows[0]).toEqual({ count: 500, unique_hashes: 500 });
    expect(
      (
        await admin.query(
          'SELECT count(DISTINCT role.code)::int AS count FROM role JOIN role_assignment assignment ON assignment.role_id=role.id WHERE assignment.revoked_at IS NULL',
        )
      ).rows[0].count,
    ).toBe(12);
    expect(
      (await admin.query('SELECT count(*)::int AS count FROM enrollment'))
        .rows[0].count,
    ).toBe(440);
  }, 300000);

  async function login(account: DemoAccount) {
    const existing = actors.get(account.userId);
    if (existing) return existing;
    const actor = await authenticate(account);
    actors.set(account.userId, actor);
    return actor;
  }

  async function authenticate(account: DemoAccount) {
    const browser = request.agent(runtime.application.getHttpServer());
    async function post(path: string, body: object) {
      const csrf = (await browser.get('/api/auth/csrf')).body.csrfToken;
      return browser
        .post(path)
        .set('origin', 'http://127.0.0.1:3000')
        .set('x-csrf-token', csrf)
        .send(body);
    }
    expect(
      (
        await post('/api/auth/password', {
          email: account.email,
          password: account.password,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await post('/api/auth/factor', {
          code: generateSync({ secret: account.totpSeed }),
          method: 'totp',
        })
      ).status,
    ).toBe(201);
    return { browser, post };
  }

  it('lets seeded students, instructors and registrars see only their authorized offerings through HTTP', async () => {
    runtime = await createApplication();
    const student = await login(accounts[60]!);
    const own = await student.browser.get('/api/memberships').expect(200);
    expect(own.body.enrollments).toHaveLength(1);
    expect(own.body.manageable).toHaveLength(0);
    const instructor = await login(accounts[4]!);
    const teaching = await instructor.browser
      .get('/api/memberships')
      .expect(200);
    expect(teaching.body.teaching.length).toBeGreaterThan(0);
    expect(teaching.body.manageable).toHaveLength(0);
    const registrar = await login(accounts[14]!);
    const catalog = await registrar.browser.get('/api/catalog').expect(200);
    expect(catalog.body.courses).toHaveLength(2);
    expect(catalog.body.offerings).toHaveLength(2);
    const forbidden = catalog.body.offerings.find(
      (offering: { id: string }) =>
        offering.id !== own.body.enrollments[0].offeringId,
    )?.id;
    await student.browser
      .get(`/api/memberships/offerings/${forbidden}`)
      .expect(403);
    const director = await login(accounts[3]!);
    const all = (await director.browser.get('/api/catalog').expect(200)).body;
    const instructorForeign = all.offerings.find(
      (item: { id: string }) =>
        !teaching.body.teaching.some(
          (duty: { offeringId: string }) => duty.offeringId === item.id,
        ),
    );
    expect(instructorForeign).toBeDefined();
    const ownAssignments = await instructor.browser
      .get('/api/assignments')
      .expect(200);
    expect(ownAssignments.body.items.length).toBeGreaterThan(0);
    await instructor.browser
      .get(`/api/assignments/${ownAssignments.body.items[0].id}`)
      .expect(200);
    const foreignStudent = accounts.find(
      (account) =>
        account.role === 'student' && account.scopeId === instructorForeign.id,
    )!;
    expect(foreignStudent).toBeDefined();
    const foreignActor = await login(foreignStudent);
    const foreignAssignments = await foreignActor.browser
      .get('/api/assignments')
      .expect(200);
    expect(foreignAssignments.body.items.length).toBeGreaterThan(0);
    await instructor.browser
      .get(`/api/assignments/${foreignAssignments.body.items[0].id}`)
      .expect(403);
    const registrarForeign = all.offerings.find(
      (item: { id: string }) =>
        !catalog.body.offerings.some(
          (delegated: { id: string }) => delegated.id === item.id,
        ),
    );
    expect(registrarForeign).toBeDefined();
    await registrar.browser
      .get(`/api/memberships/offerings/${catalog.body.offerings[0].id}`)
      .expect(200);
    await registrar.browser
      .get(`/api/memberships/offerings/${registrarForeign.id}`)
      .expect(403);
  });

  it('serves clean published PDFs, announcements, extensions and the exact amended result without disclosing drafts or another offering', async () => {
    const student = await login(accounts[60]!);
    const materials = await student.browser.get('/api/materials').expect(200);
    expect(materials.body.items).toHaveLength(1);
    const download = await student.browser
      .get(`/api/materials/${materials.body.items[0].id}/download`)
      .expect(200);
    expect(download.headers['content-type']).toContain('application/pdf');
    expect(download.body.subarray(0, 8).toString()).toBe('%PDF-1.7');
    expect(
      (await student.browser.get('/api/announcements').expect(200)).body.items,
    ).toHaveLength(1);
    const assignments = await student.browser
      .get('/api/assignments')
      .expect(200);
    expect(assignments.body.items).toHaveLength(2);
    expect(
      assignments.body.items.filter(
        (item: { deadlineSource: string }) =>
          item.deadlineSource === 'EXTENSION',
      ),
    ).toHaveLength(1);
    const results = await student.browser
      .get('/api/grades/results')
      .expect(200);
    const released = results.body.items.filter(
      (item: { result: unknown }) => item.result !== null,
    );
    expect(released).toHaveLength(1);
    expect(released[0].result).toMatchObject({
      score: 82,
      revision: 2,
      amended: true,
      maximumScore: 100,
    });
    expect(
      released[0].result.history.map((item: { score: number }) => item.score),
    ).toEqual([78, 82]);
    expect(JSON.stringify(results.body)).not.toContain(
      'Synthetic draft feedback',
    );
    const classmate = await login(accounts[68]!);
    const ownResults = await classmate.browser
      .get('/api/grades/results')
      .expect(200);
    expect(
      ownResults.body.items.every(
        (item: { result: unknown }) => item.result === null,
      ),
    ).toBe(true);
    const instructor = await login(accounts[4]!);
    const marking = await instructor.browser
      .get('/api/grades/assignments')
      .expect(200);
    expect(
      marking.body.items.some((item: { students: { draft: unknown }[] }) =>
        item.students.some((student) => student.draft !== null),
      ),
    ).toBe(true);
    const foreign = await login(accounts[61]!);
    await foreign.browser
      .get(`/api/materials/${materials.body.items[0].id}/download`)
      .expect(403);
    await foreign.browser
      .get(`/api/assignments/${assignments.body.items[0].id}`)
      .expect(403);
    await instructor.browser
      .get(
        `/api/grades/assignments/${(await foreign.browser.get('/api/assignments')).body.items[0].id}`,
      )
      .expect(403);
    const registrar = await login(accounts[14]!);
    await registrar.browser
      .get(`/api/materials/${materials.body.items[0].id}/download`)
      .expect(403);
  });

  it('contains the Simpsons University hierarchy and audited academic lifecycle records', async () => {
    const director = await login(accounts[3]!);
    const catalog = (await director.browser.get('/api/catalog').expect(200))
      .body;
    expect(
      catalog.organizations.find(
        (item: { kind: string }) => item.kind === 'UNIVERSITY',
      ).name,
    ).toBe('Simpsons University');
    expect(
      catalog.organizations.filter(
        (item: { kind: string }) => item.kind === 'FACULTY',
      ),
    ).toHaveLength(2);
    expect(
      catalog.organizations.filter(
        (item: { kind: string }) => item.kind === 'DEPARTMENT',
      ),
    ).toHaveLength(4);
    expect(catalog.terms).toHaveLength(2);
    expect(
      catalog.terms.map((term: { timeZone: string }) => term.timeZone),
    ).toEqual(['UTC', 'UTC']);
    expect(catalog.courses).toHaveLength(8);
    expect(catalog.offerings).toHaveLength(8);
    const persisted = await admin.query(`SELECT
      (SELECT count(*)::int FROM material WHERE status='PUBLISHED') AS materials,
      (SELECT count(*)::int FROM announcement WHERE status='PUBLISHED') AS announcements,
      (SELECT count(*)::int FROM assignment) AS assignments,
      (SELECT count(*)::int FROM extension) AS extensions,
      (SELECT count(*)::int FROM submission_attempt) AS attempts,
      (SELECT count(*)::int FROM private_file WHERE status='CLEAN') AS clean_files,
      (SELECT count(*)::int FROM grade_draft) AS drafts,
      (SELECT count(*)::int FROM grade_publication) AS publications,
      (SELECT count(*)::int FROM grade_amendment WHERE status='APPROVED') AS amendments,
      (SELECT count(*)::int FROM audit_event WHERE action='demo.synthetic-identity.bootstrapped') AS identities_audited`);
    expect(persisted.rows[0]).toEqual({
      materials: 8,
      announcements: 8,
      assignments: 16,
      extensions: 8,
      attempts: 32,
      clean_files: 40,
      drafts: 16,
      publications: 9,
      amendments: 1,
      identities_audited: 500,
    });
  });

  it('attributes baseline student roles to synthetic bootstrap, never to a registrar decision', async () => {
    const grants =
      await admin.query(`SELECT event.action,event.actor_id,event.outcome,role.code,assignment.scope_type
      FROM audit_event event JOIN role_assignment assignment ON assignment.id=event.target_id
      JOIN role ON role.id=assignment.role_id WHERE role.code='student'`);
    expect(grants.rows).toHaveLength(440);
    for (const grant of grants.rows)
      expect(grant).toEqual({
        action: 'demo.student-role.bootstrapped',
        actor_id: null,
        outcome: 'synthetic-only',
        code: 'student',
        scope_type: 'SELF',
      });
  });

  it('refuses an occupied demo database without changing credentials or persisted account counts', async () => {
    const digest = () =>
      createHash('sha256').update(readFileSync(path)).digest('hex');
    const before = digest();
    await expect(seedDemo({ credentialsFile })).rejects.toThrow(
      'empty demo database',
    );
    expect(digest()).toBe(before);
    expect(
      (
        await admin.query(
          "SELECT count(*)::int AS count FROM user_account WHERE email_canonical LIKE 'simpsons-%@example.invalid'",
        )
      ).rows[0].count,
    ).toBe(500);
  });
});
