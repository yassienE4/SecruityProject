import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { AuditService } from '../../src/audit.service';
import { createApplication } from '../../src/create-app';
import { DatabaseService } from '../../src/database.service';
import { readEnvironment } from '../../src/environment';

describe('real PostgreSQL local foundation', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let apiDatabase: DatabaseService;

  beforeAll(async () => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test' ||
      new URL(environment.DATABASE_URL).port !== '55433'
    )
      throw new Error('Disposable integration environment required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    runtime = await createApplication();
    apiDatabase = runtime.application.get(DatabaseService);
  });

  afterAll(async () => {
    await runtime?.close();
    await admin?.end();
  });

  it('serves minimal readiness and rejects unknown application routes', async () => {
    await request(runtime.application.getHttpServer())
      .get('/api/health/ready')
      .expect(200, { status: 'ok', storage: 'unverified-local' });
    await request(runtime.application.getHttpServer())
      .get('/api/grades')
      .expect(404);
  });

  it('persists session-bound CSRF state and rejects missing, foreign and cross-session tokens', async () => {
    const server = runtime.application.getHttpServer();
    const first = request.agent(server);
    const second = request.agent(server);
    const tokenResponse = await first.get('/api/local-probe/csrf').expect(200);
    const firstToken = tokenResponse.body.csrfToken as string;
    const secondToken = (await second.get('/api/local-probe/csrf').expect(200))
      .body.csrfToken as string;
    expect(firstToken).not.toBe(secondToken);
    const cookie = tokenResponse.headers['set-cookie']?.[0] ?? '';
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(
      (await admin.query('SELECT count(*)::int AS count FROM session')).rows[0]
        .count,
    ).toBeGreaterThanOrEqual(2);
    await first
      .post('/api/local-probe/echo')
      .set('origin', 'http://127.0.0.1:3000')
      .set('x-csrf-token', firstToken)
      .expect(201, { status: 'csrf-verified', authenticated: false });
    await first
      .post('/api/local-probe/echo')
      .set('origin', 'http://127.0.0.1:3000')
      .expect(403);
    await first
      .post('/api/local-probe/echo')
      .set('origin', 'https://attacker.invalid')
      .set('x-csrf-token', firstToken)
      .expect(403);
    await first
      .post('/api/local-probe/echo')
      .set('x-csrf-token', firstToken)
      .expect(403);
    await second
      .post('/api/local-probe/echo')
      .set('origin', 'http://127.0.0.1:3000')
      .set('x-csrf-token', firstToken)
      .expect(403);
  });

  it('commits a synthetic mutation, audit and outbox together', async () => {
    const person = await runtime.application
      .get(AuditService)
      .createSyntheticPerson('Synthetic atomicity probe');
    expect(
      await apiDatabase.auditEvent.count({ where: { targetId: person.id } }),
    ).toBe(1);
    expect(
      await apiDatabase.outboxEvent.count({
        where: { dedupeKey: `person:${person.id}` },
      }),
    ).toBe(1);
  });

  it('rolls back the mutation if mandatory audit recording fails', async () => {
    const name = `Synthetic rollback ${randomUUID()}`;
    await admin.query('REVOKE INSERT ON audit_event FROM aegis_api');
    try {
      await expect(
        runtime.application.get(AuditService).createSyntheticPerson(name),
      ).rejects.toThrow();
      expect(
        await apiDatabase.person.count({ where: { displayName: name } }),
      ).toBe(0);
    } finally {
      await admin.query('GRANT INSERT ON audit_event TO aegis_api');
    }
  });

  it('rolls back the mutation and audit if mandatory outbox insertion fails', async () => {
    const name = `Synthetic outbox rollback ${randomUUID()}`;
    const auditCount = await apiDatabase.auditEvent.count();
    await admin.query('REVOKE INSERT ON outbox_event FROM aegis_api');
    try {
      await expect(
        runtime.application.get(AuditService).createSyntheticPerson(name),
      ).rejects.toThrow();
      expect(
        await apiDatabase.person.count({ where: { displayName: name } }),
      ).toBe(0);
      expect(await apiDatabase.auditEvent.count()).toBe(auditCount);
    } finally {
      await admin.query('GRANT INSERT ON outbox_event TO aegis_api');
    }
  });

  it('bounds API database waits when a mutation is blocked', async () => {
    const locker = await admin.connect();
    const name = `Synthetic lock timeout ${randomUUID()}`;
    const safetyRelease = setTimeout(
      () => void locker.query('ROLLBACK'),
      10000,
    );
    try {
      await locker.query('BEGIN');
      await locker.query('LOCK TABLE person IN ACCESS EXCLUSIVE MODE');
      const started = Date.now();
      await expect(
        runtime.application.get(AuditService).createSyntheticPerson(name),
      ).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(8000);
    } finally {
      clearTimeout(safetyRelease);
      await locker.query('ROLLBACK');
      locker.release();
    }
    expect(
      await apiDatabase.person.count({ where: { displayName: name } }),
    ).toBe(0);
  });

  it('denies runtime DDL, audit tampering and worker access to account data', async () => {
    await expect(
      apiDatabase.$executeRawUnsafe('CREATE TABLE must_not_exist (id int)'),
    ).rejects.toThrow();
    await expect(
      apiDatabase.$executeRawUnsafe(
        "UPDATE audit_event SET outcome = 'tampered'",
      ),
    ).rejects.toThrow();
    await expect(
      apiDatabase.$executeRawUnsafe('DELETE FROM audit_event'),
    ).rejects.toThrow();
    const identities = await admin.query(
      "SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls FROM pg_roles WHERE rolname IN ('aegis_migrator', 'aegis_api', 'aegis_worker')",
    );
    expect(identities.rows).toHaveLength(3);
    for (const identity of identities.rows) {
      expect(identity).toMatchObject({
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        rolbypassrls: false,
      });
    }
    const worker = new Pool({
      connectionString: readEnvironment().WORKER_DATABASE_URL,
    });
    try {
      await expect(
        worker.query('SELECT * FROM user_account'),
      ).rejects.toThrow();
      await expect(
        worker.query('CREATE TABLE must_not_exist (id int)'),
      ).rejects.toThrow();
    } finally {
      await worker.end();
    }
  });

  it('enforces exact scope shape and validity constraints in PostgreSQL', async () => {
    const person = await apiDatabase.person.create({
      data: { displayName: 'Synthetic scope probe' },
    });
    const account = await apiDatabase.userAccount.create({
      data: {
        personId: person.id,
        emailCanonical: `${person.id}@example.invalid`,
      },
    });
    const role = await apiDatabase.role.create({
      data: { code: `synthetic.${randomUUID()}` },
    });
    await expect(
      apiDatabase.roleAssignment.create({
        data: {
          userId: account.id,
          roleId: role.id,
          scopeType: 'ORG_UNIT',
          validFrom: new Date(),
        },
      }),
    ).rejects.toThrow();
    await expect(
      apiDatabase.roleAssignment.create({
        data: {
          userId: account.id,
          roleId: role.id,
          scopeType: 'SELF',
          offeringId: randomUUID(),
          validFrom: new Date(),
        },
      }),
    ).rejects.toThrow();
    await expect(
      apiDatabase.roleAssignment.create({
        data: {
          userId: account.id,
          roleId: role.id,
          scopeType: 'SELF',
          validFrom: new Date(),
          validUntil: new Date(0),
        },
      }),
    ).rejects.toThrow();
    await apiDatabase.roleAssignment.create({
      data: {
        userId: account.id,
        roleId: role.id,
        scopeType: 'SELF',
        validFrom: new Date(),
      },
    });
  });
});
