import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { generateSync } from 'otplib';
import { previousTotpEpoch } from '../helpers/totp';
import { createApplication } from '../../src/create-app';
import { readEnvironment } from '../../src/environment';
import { tokenDigest } from '../../src/invitation-crypto';
import {
  seedAcademicTerm,
  seedCatalogAuthority,
  seedCourse,
  seedOffering,
  seedOrgUnit,
} from '../helpers/catalog';
import { resetAttemptLedger } from '../helpers/attempts';

const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';

describe('organization, catalog and offering administration through HTTP and real PostgreSQL', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let registrar: Awaited<ReturnType<typeof actor>>;
  let outsider: Awaited<ReturnType<typeof actor>>;
  let university: string;
  let faculty: string;
  let otherFaculty: string;
  let department: string;
  let otherDepartment: string;
  const root = '/api/catalog';

  beforeAll(async () => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable database required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    runtime = await createApplication();
    await resetAttemptLedger(admin);
    registrar = await actor('Synthetic registrar');
    outsider = await actor('Synthetic unrelated registrar');
  });
  beforeEach(async () => {
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
    );
    await admin.query(
      'UPDATE governance_delegation SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
    );
    const existing = await admin.query(
      "SELECT id FROM org_unit WHERE kind='UNIVERSITY'",
    );
    university =
      existing.rows[0]?.id ??
      (await seedOrgUnit(admin, {
        kind: 'UNIVERSITY',
        code: 'SYNTH-UNI',
        name: 'Synthetic University',
      }));
    faculty = await seedOrgUnit(admin, {
      kind: 'FACULTY',
      parentId: university,
      code: `FAC-${short()}`,
      name: 'Synthetic Faculty of Computing',
    });
    otherFaculty = await seedOrgUnit(admin, {
      kind: 'FACULTY',
      parentId: university,
      code: `FAC-${short()}`,
      name: 'Synthetic Faculty of Arts',
    });
    department = await seedOrgUnit(admin, {
      kind: 'DEPARTMENT',
      parentId: faculty,
      code: `DEP-${short()}`,
      name: 'Synthetic Department of Security',
    });
    otherDepartment = await seedOrgUnit(admin, {
      kind: 'DEPARTMENT',
      parentId: otherFaculty,
      code: `DEP-${short()}`,
      name: 'Synthetic Department of History',
    });
    await seedCatalogAuthority(admin, {
      userId: registrar.userId,
      scopeType: 'UNIVERSITY',
    });
  });
  afterAll(async () => {
    await runtime?.close();
    await admin?.end();
  });

  function short() {
    return randomUUID().slice(0, 8).toUpperCase();
  }

  async function actor(name: string) {
    const browser = request.agent(runtime.application.getHttpServer());
    async function post(path: string, body: object) {
      const csrf = (await browser.get('/api/auth/csrf')).body.csrfToken;
      return browser
        .post(path)
        .set('origin', origin)
        .set('x-csrf-token', csrf)
        .send(body);
    }
    const userId = randomUUID();
    const personId = randomUUID();
    const token = randomBytes(32).toString('base64url');
    await admin.query('INSERT INTO person(id,display_name) VALUES ($1,$2)', [
      personId,
      name,
    ]);
    await admin.query(
      'INSERT INTO user_account(id,person_id,email_canonical) VALUES ($1,$2,$3)',
      [userId, personId, `catalog-${userId}@example.invalid`],
    );
    await admin.query(
      "INSERT INTO action_token(id,user_id,purpose,token_hash,expires_at) VALUES ($1,$2,'INVITATION',$3,now()+interval '10 minutes')",
      [randomUUID(), userId, tokenDigest(token)],
    );
    expect((await post('/api/activation', { token, password })).status).toBe(
      201,
    );
    const enrollment = await post('/api/auth/enrollment', {});
    expect(enrollment.status).toBe(201);
    expect(
      (
        await post('/api/auth/factor', {
          code: generateSync({
            secret: enrollment.body.secret,
            epoch: await previousTotpEpoch(),
          }),
          method: 'totp',
        })
      ).status,
    ).toBe(201);
    return { userId, personId, browser, post };
  }

  function term(overrides: object = {}) {
    return {
      code: `T-${short()}`,
      name: 'Synthetic Autumn Term',
      startsAt: new Date(Date.UTC(2027, 8, 1, 8, 0, 0)).toISOString(),
      endsAt: new Date(Date.UTC(2027, 11, 20, 18, 0, 0)).toISOString(),
      timeZone: 'Europe/Berlin',
      ...overrides,
    };
  }

  async function createTerm(acting = registrar) {
    const response = await acting.post(
      `${root}/terms`,
      term({
        code: `T-${short()}`,
      }),
    );
    expect(response.status).toBe(201);
    return response.body as {
      id: string;
      startsAt: string;
      timeZone: string;
      status: string;
      version: number;
    };
  }

  async function createOffering(input?: {
    courseId?: string;
    termId?: string;
    sectionCode?: string;
  }) {
    const courseId =
      input?.courseId ??
      (
        await registrar.post(`${root}/courses`, {
          departmentId: department,
          code: `CRS-${short()}`,
          title: 'Synthetic Security Engineering',
        })
      ).body.id;
    const termId = input?.termId ?? (await createTerm()).id;
    const response = await registrar.post(`${root}/offerings`, {
      courseId,
      termId,
      sectionCode: input?.sectionCode ?? 'A',
    });
    expect(response.status).toBe(201);
    return response.body as {
      id: string;
      status: string;
      version: number;
      orgUnitId: string;
    };
  }

  it('runs the complete allowed management flow with transactional audit and UTC instants', async () => {
    const created = await registrar.post(`${root}/organizations`, {
      parentId: faculty,
      kind: 'DEPARTMENT',
      code: `DEP-${short()}`,
      name: 'Synthetic Department of Cryptography',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      parentId: faculty,
      kind: 'DEPARTMENT',
      version: 0,
    });

    const createdTerm = await registrar.post(`${root}/terms`, term());
    expect(createdTerm.status).toBe(201);
    expect(createdTerm.body.startsAt).toMatch(/Z$/);
    expect(createdTerm.body).toMatchObject({
      timeZone: 'Europe/Berlin',
      status: 'PLANNED',
    });

    const course = await registrar.post(`${root}/courses`, {
      departmentId: created.body.id,
      code: `CRS-${short()}`,
      title: 'Synthetic Applied Cryptography',
      description: 'Synthetic catalog description.',
    });
    expect(course.status).toBe(201);

    const offering = await registrar.post(`${root}/offerings`, {
      courseId: course.body.id,
      termId: createdTerm.body.id,
      sectionCode: 'A',
    });
    expect(offering.status).toBe(201);
    expect(offering.body).toMatchObject({
      status: 'DRAFT',
      orgUnitId: created.body.id,
      sectionCode: 'A',
    });

    const repeat = await registrar.post(`${root}/offerings`, {
      courseId: course.body.id,
      termId: createdTerm.body.id,
      sectionCode: 'B',
    });
    expect(repeat.status).toBe(201);
    expect(repeat.body.id).not.toBe(offering.body.id);
    expect(
      (
        await registrar.post(`${root}/offerings`, {
          courseId: course.body.id,
          termId: createdTerm.body.id,
          sectionCode: 'B',
        })
      ).status,
    ).toBe(409);

    let version = offering.body.version as number;
    for (const to of ['OPEN', 'CLOSED', 'ARCHIVED']) {
      const moved = await registrar.post(
        `${root}/offerings/${offering.body.id}/lifecycle`,
        { to, expectedVersion: String(version) },
      );
      expect(moved.status).toBe(201);
      expect(moved.body.status).toBe(to);
      version = moved.body.version;
    }
    expect(
      (
        await admin.query('SELECT archived_at FROM offering WHERE id=$1', [
          offering.body.id,
        ])
      ).rows[0].archived_at,
    ).toBeInstanceOf(Date);

    const catalog = await registrar.browser.get(root).expect(200);
    expect(catalog.body.organizations).toContainEqual(
      expect.objectContaining({ id: created.body.id, kind: 'DEPARTMENT' }),
    );
    expect(catalog.body.terms).toContainEqual(
      expect.objectContaining({
        id: createdTerm.body.id,
        timeZone: 'Europe/Berlin',
      }),
    );
    expect(catalog.body.offerings).toContainEqual(
      expect.objectContaining({
        id: offering.body.id,
        status: 'ARCHIVED',
        sectionCode: 'A',
      }),
    );
    const audit = await admin.query(
      'SELECT action FROM audit_event WHERE target_id = ANY($1::uuid[]) ORDER BY action',
      [
        [
          created.body.id,
          createdTerm.body.id,
          course.body.id,
          offering.body.id,
          repeat.body.id,
        ],
      ],
    );
    expect(audit.rows.map((row) => row.action)).toEqual(
      expect.arrayContaining([
        'organization.created',
        'term.created',
        'catalog.course.created',
        'offering.created',
        'offering.archived',
      ]),
    );
  });

  it('requires MFA, session CSRF, the exact origin and strict bounded input', async () => {
    await request(runtime.application.getHttpServer()).get(root).expect(403);
    await registrar.browser
      .post(`${root}/organizations`)
      .set('origin', origin)
      .send({ parentId: faculty, kind: 'DEPARTMENT', code: 'X-1', name: 'X' })
      .expect(403);
    await registrar.browser
      .post(`${root}/organizations`)
      .set('origin', 'http://attacker.invalid')
      .set('x-csrf-token', 'synthetic')
      .send({ parentId: faculty, kind: 'DEPARTMENT', code: 'X-1', name: 'X' })
      .expect(403);
    expect(
      (
        await registrar.post(`${root}/organizations`, {
          parentId: faculty,
          kind: 'DEPARTMENT',
          code: `DEP-${short()}`,
          name: 'Synthetic department',
          privileged: true,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await registrar.post(`${root}/organizations`, {
          parentId: faculty,
          kind: 'PLANET',
          code: `DEP-${short()}`,
          name: 'Synthetic department',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await registrar.post(`${root}/organizations`, {
          parentId: faculty,
          kind: 'DEPARTMENT',
          code: 'lower-case',
          name: 'Synthetic department',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await registrar.post(`${root}/organizations`, {
          parentId: faculty,
          kind: 'DEPARTMENT',
          code: `DEP-${short()}`,
          name: 'x'.repeat(400),
        })
      ).status,
    ).toBe(400);
    expect(
      (await registrar.post(`${root}/terms`, term({ endsAt: new Date(0) })))
        .status,
    ).toBe(400);
    expect(
      (await registrar.post(`${root}/terms`, term({ timeZone: 'Mars/Base' })))
        .status,
    ).toBe(400);
    expect(
      (await registrar.post(`${root}/terms`, term({ startsAt: 'tomorrow' })))
        .status,
    ).toBe(400);
  });

  it('denies actors without the catalog actions and denies planted catalog grants to non-registry roles', async () => {
    await outsider.browser.get(root).expect(403);
    expect(
      (
        await outsider.post(`${root}/organizations`, {
          parentId: faculty,
          kind: 'DEPARTMENT',
          code: `DEP-${short()}`,
          name: 'Synthetic unauthorized department',
        })
      ).status,
    ).toBe(403);
    for (const role of [
      'student',
      'instructor',
      'academic_manager',
      'student_support',
      'platform_administrator',
      'security_officer',
      'auditor',
    ]) {
      await admin.query(
        'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
        [outsider.userId],
      );
      const authority = await seedCatalogAuthority(admin, {
        userId: outsider.userId,
        role: 'registrar',
        scopeType: 'UNIVERSITY',
      });
      await admin.query(
        'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT(code) DO NOTHING',
        [randomUUID(), role],
      );
      await admin.query(
        'UPDATE role_assignment SET role_id=(SELECT id FROM role WHERE code=$1) WHERE id=$2',
        [role, authority.assignmentId],
      );
      await outsider.browser.get(root).expect(403);
      expect(
        (await outsider.post(`${root}/terms`, term({ code: `T-${short()}` })))
          .status,
      ).toBe(403);
    }
  });

  it('denies cross-scope creation and mutation for a faculty-scoped registrar without leaking rows', async () => {
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
      [registrar.userId],
    );
    await seedCatalogAuthority(admin, {
      userId: registrar.userId,
      scopeType: 'ORG_UNIT',
      scopeId: faculty,
    });
    const visible = await registrar.browser.get(root).expect(200);
    const visibleIds = visible.body.organizations.map(
      (organization: { id: string }) => organization.id,
    );
    expect(visibleIds).toContain(faculty);
    expect(visibleIds).toContain(department);
    expect(visibleIds).not.toContain(otherFaculty);
    expect(visibleIds).not.toContain(otherDepartment);
    expect(
      (
        await registrar.post(`${root}/organizations`, {
          parentId: otherFaculty,
          kind: 'DEPARTMENT',
          code: `DEP-${short()}`,
          name: 'Synthetic cross-scope department',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await registrar.post(`${root}/courses`, {
          departmentId: otherDepartment,
          code: `CRS-${short()}`,
          title: 'Synthetic cross-scope course',
        })
      ).status,
    ).toBe(403);
    const foreignOffering = await seedOffering(admin, {
      courseId: await seedCourse(admin, {
        departmentId: otherDepartment,
        code: `CRS-${short()}`,
      }),
      termId: await seedAcademicTerm(admin, {
        code: `T-${short()}`,
        startsAt: new Date(Date.UTC(2027, 8, 1)),
        endsAt: new Date(Date.UTC(2027, 11, 20)),
      }),
      orgUnitId: otherDepartment,
    });
    expect(
      (
        await registrar.post(`${root}/offerings/${foreignOffering}/lifecycle`, {
          to: 'OPEN',
          expectedVersion: '0',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await registrar.post(`${root}/organizations/${otherFaculty}/update`, {
          name: 'Synthetic renamed faculty',
          expectedVersion: '0',
        })
      ).status,
    ).toBe(403);
  });

  it('rejects invalid offering lifecycle transitions from the API and from direct SQL', async () => {
    const offering = await createOffering();
    for (const to of ['CLOSED', 'ARCHIVED', 'DRAFT'] as const) {
      expect(
        (
          await registrar.post(`${root}/offerings/${offering.id}/lifecycle`, {
            to,
            expectedVersion: '0',
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await admin.query('SELECT status FROM offering WHERE id=$1', [
            offering.id,
          ])
        ).rows[0].status,
      ).toBe('DRAFT');
    }
    expect(
      (
        await registrar.post(`${root}/offerings/${offering.id}/lifecycle`, {
          to: 'OPEN',
          expectedVersion: '7',
        })
      ).status,
    ).toBe(409);
    await expect(
      admin.query("UPDATE offering SET status='CLOSED' WHERE id=$1", [
        offering.id,
      ]),
    ).rejects.toThrow('Invalid offering lifecycle transition');
    await expect(
      admin.query(
        "UPDATE offering SET status='ARCHIVED', archived_at=clock_timestamp() WHERE id=$1",
        [offering.id],
      ),
    ).rejects.toThrow('Invalid offering lifecycle transition');
    expect(
      (
        await registrar.post(`${root}/offerings/${offering.id}/lifecycle`, {
          to: 'OPEN',
          expectedVersion: '0',
        })
      ).status,
    ).toBe(201);
    await expect(
      admin.query("UPDATE offering SET status='DRAFT' WHERE id=$1", [
        offering.id,
      ]),
    ).rejects.toThrow('Invalid offering lifecycle transition');
    await expect(
      admin.query(
        "UPDATE offering SET status='ARCHIVED', archived_at=clock_timestamp() WHERE id=$1",
        [offering.id],
      ),
    ).rejects.toThrow('Invalid offering lifecycle transition');
    expect(
      (
        await registrar.post(`${root}/offerings/${offering.id}/lifecycle`, {
          to: 'CLOSED',
          expectedVersion: '1',
        })
      ).status,
    ).toBe(201);
    await expect(
      admin.query("UPDATE offering SET status='OPEN' WHERE id=$1", [
        offering.id,
      ]),
    ).rejects.toThrow('Invalid offering lifecycle transition');
    await expect(
      admin.query(
        "UPDATE offering SET status='ARCHIVED', archived_at=clock_timestamp() WHERE id=$1",
        [offering.id],
      ),
    ).resolves.toBeTruthy();
    await expect(
      admin.query("UPDATE offering SET section_code='B' WHERE id=$1", [
        offering.id,
      ]),
    ).rejects.toThrow('read-only');
    await expect(
      admin.query('DELETE FROM offering WHERE id=$1', [offering.id]),
    ).rejects.toThrow('cannot be deleted');
  });

  it('keeps archived offerings read-only through the API and refuses reopen', async () => {
    const offering = await createOffering();
    let version = offering.version;
    for (const to of ['OPEN', 'CLOSED', 'ARCHIVED']) {
      const response = await registrar.post(
        `${root}/offerings/${offering.id}/lifecycle`,
        { to, expectedVersion: String(version) },
      );
      expect(response.status).toBe(201);
      version = response.body.version;
    }
    for (const body of [
      { to: 'OPEN', expectedVersion: String(version) },
      { to: 'ARCHIVED', expectedVersion: String(version) },
      { to: 'DRAFT', expectedVersion: String(version) },
    ]) {
      expect(
        (
          await registrar.post(
            `${root}/offerings/${offering.id}/lifecycle`,
            body,
          )
        ).status,
      ).toBe(409);
    }
    expect(
      (
        await registrar.post(`${root}/offerings/${offering.id}/update`, {
          sectionCode: 'Z',
          expectedVersion: String(version),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await admin.query('SELECT status FROM offering WHERE id=$1', [
          offering.id,
        ])
      ).rows[0].status,
    ).toBe('ARCHIVED');
  });

  it('rejects hierarchy cycles, invalid parent kinds and cross-organization courses at the database', async () => {
    await expect(
      admin.query('UPDATE org_unit SET parent_id=id WHERE id=$1', [faculty]),
    ).rejects.toThrow('cycle');
    await expect(
      admin.query('UPDATE org_unit SET parent_id=$1 WHERE id=$2', [
        department,
        faculty,
      ]),
    ).rejects.toThrow('cycle');
    await expect(
      admin.query(
        "INSERT INTO permission_organization(id,label) VALUES ($1,'Synthetic orphan')",
        [randomUUID()],
      ),
    ).resolves.toBeTruthy();
    // The authorization projection must exist before the guard can report the
    // academic shape error; otherwise the foreign key fails first.
    const underDepartment = randomUUID();
    await admin.query(
      "INSERT INTO permission_organization(id,label) VALUES ($1,'Synthetic faculty')",
      [underDepartment],
    );
    await expect(
      admin.query(
        "INSERT INTO org_unit(id,permission_organization_id,parent_id,kind,code,name) VALUES ($1,$1,$2,'FACULTY',$3,'Synthetic faculty')",
        [underDepartment, department, `FAC-${short()}`],
      ),
    ).rejects.toThrow('faculty must belong to the university root');
    await admin.query('DELETE FROM permission_organization WHERE id=$1', [
      underDepartment,
    ]);
    const underFaculty = randomUUID();
    await admin.query(
      "INSERT INTO permission_organization(id,label) VALUES ($1,'Synthetic department')",
      [underFaculty],
    );
    // A department's parent must be a faculty, and `department` is itself a
    // department, so this is the invalid shape the guard must reject.
    await expect(
      admin.query(
        "INSERT INTO org_unit(id,permission_organization_id,parent_id,kind,code,name) VALUES ($1,$1,$2,'DEPARTMENT',$3,'Synthetic department')",
        [underFaculty, department, `DEP-${short()}`],
      ),
    ).rejects.toThrow('department must belong to a faculty');
    await admin.query('DELETE FROM permission_organization WHERE id=$1', [
      underFaculty,
    ]);
    await expect(
      admin.query(
        "INSERT INTO org_unit(id,permission_organization_id,parent_id,kind,code,name) VALUES ($1,$1,NULL,'UNIVERSITY',$2,'Second university')",
        [randomUUID(), `UNI-${short()}`],
      ),
    ).rejects.toThrow();
    await expect(
      admin.query(
        'INSERT INTO course(id,department_id,code,title) VALUES ($1,$2,$3,$4)',
        [randomUUID(), faculty, `CRS-${short()}`, 'Synthetic invalid course'],
      ),
    ).rejects.toThrow('must belong to a department');
    // Course identity is immutable: changing the code of an existing catalog
    // course is refused even though the row is otherwise writable.
    const editable = await seedCourse(admin, {
      departmentId: department,
      code: `CRS-${short()}`,
    });
    await expect(
      admin.query('UPDATE course SET code=$1 WHERE id=$2', [
        `CRS-${short()}`,
        editable,
      ]),
    ).rejects.toThrow('identity is immutable');
    await expect(
      admin.query('UPDATE org_unit SET code=$1 WHERE id=$2', [
        `DEP-${short()}`,
        department,
      ]),
    ).rejects.toThrow('immutable');
  });

  it('rejects a cycle attempted through the API and leaves the hierarchy unchanged', async () => {
    const before = (
      await admin.query('SELECT parent_id FROM org_unit WHERE id=$1', [faculty])
    ).rows[0].parent_id;
    expect(
      (
        await registrar.post(`${root}/organizations/${faculty}/update`, {
          parentId: department,
          expectedVersion: '0',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await admin.query('SELECT parent_id FROM org_unit WHERE id=$1', [
          faculty,
        ])
      ).rows[0].parent_id,
    ).toBe(before);
  });

  it('fails closed instead of broadening an existing delegated grant when an organization moves', async () => {
    const movable = await seedOrgUnit(admin, {
      kind: 'DEPARTMENT',
      parentId: otherFaculty,
      code: `DEP-${short()}`,
      name: 'Synthetic movable department',
    });
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
      [registrar.userId],
    );
    // Catalog authority stays inside the faculty; hierarchy administration is
    // separately delegated university-wide. The two never merge.
    await seedCatalogAuthority(admin, {
      userId: registrar.userId,
      scopeType: 'ORG_UNIT',
      scopeId: faculty,
      actions: [
        'organization.read',
        'catalog.read',
        'catalog.create',
        'catalog.update',
        'term.read',
        'offering.read',
        'offering.create',
        'offering.update',
        'offering.lifecycle',
      ],
    });
    await seedCatalogAuthority(admin, {
      userId: registrar.userId,
      scopeType: 'UNIVERSITY',
      actions: ['organization.create', 'organization.update'],
    });
    // Authority over the department was never granted, so the move is refused at
    // the source rather than accepted because the destination happens to be in
    // scope.
    expect(
      (
        await registrar.post(`${root}/courses`, {
          departmentId: movable,
          code: `CRS-${short()}`,
          title: 'Synthetic course in an unrelated department',
        })
      ).status,
    ).toBe(403);
    const bareFacultyA = await seedOrgUnit(admin, {
      kind: 'FACULTY',
      parentId: university,
      code: `FAC-${short()}`,
      name: 'Synthetic bare faculty A',
    });
    const bareFacultyB = await seedOrgUnit(admin, {
      kind: 'FACULTY',
      parentId: university,
      code: `FAC-${short()}`,
      name: 'Synthetic bare faculty B',
    });
    const loose = await seedOrgUnit(admin, {
      kind: 'DEPARTMENT',
      parentId: bareFacultyA,
      code: `DEP-${short()}`,
      name: 'Synthetic loose department',
    });
    expect(
      (
        await registrar.post(`${root}/organizations/${loose}/update`, {
          parentId: bareFacultyB,
          expectedVersion: '0',
        })
      ).status,
    ).toBe(201);
    // Landing a unit inside a faculty that already carries a live delegation is
    // refused outright: the academic hierarchy changed, the authority did not.
    expect(
      (
        await registrar.post(`${root}/organizations/${loose}/update`, {
          parentId: faculty,
          expectedVersion: '1',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await registrar.post(`${root}/organizations/${movable}/update`, {
          parentId: faculty,
          expectedVersion: '0',
        })
      ).status,
    ).toBe(409);
    expect(
      (await admin.query('SELECT parent_id FROM org_unit WHERE id=$1', [loose]))
        .rows[0].parent_id,
    ).toBe(bareFacultyB);
    const grantee = await admin.query(
      'SELECT count(*)::int AS count FROM role_assignment WHERE user_id=$1 AND org_unit_id=$2 AND revoked_at IS NULL',
      [registrar.userId, loose],
    );
    expect(grantee.rows[0].count).toBe(0);

    // A move that would reinterpret live authority or live offerings is refused outright.
    const termId = await seedAcademicTerm(admin, {
      code: `T-${short()}`,
      startsAt: new Date(Date.UTC(2027, 0, 5)),
      endsAt: new Date(Date.UTC(2027, 5, 5)),
    });
    const anchored = await seedOrgUnit(admin, {
      kind: 'DEPARTMENT',
      parentId: otherFaculty,
      code: `DEP-${short()}`,
      name: 'Synthetic anchored department',
    });
    await seedCatalogAuthority(admin, {
      userId: registrar.userId,
      scopeType: 'ORG_UNIT',
      scopeId: anchored,
    });
    const offeringId = await seedOffering(admin, {
      courseId: await seedCourse(admin, {
        departmentId: anchored,
        code: `CRS-${short()}`,
      }),
      termId,
      orgUnitId: anchored,
      sectionCode: 'A',
    });
    expect(
      (
        await registrar.post(`${root}/offerings/${offeringId}/lifecycle`, {
          to: 'OPEN',
          expectedVersion: '0',
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await registrar.post(`${root}/organizations/${anchored}/update`, {
          parentId: faculty,
          expectedVersion: '0',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await admin.query('SELECT parent_id FROM org_unit WHERE id=$1', [
          anchored,
        ])
      ).rows[0].parent_id,
    ).toBe(otherFaculty);
    expect((await registrar.browser.get(root)).body.offerings).toContainEqual(
      expect.objectContaining({ id: offeringId, status: 'OPEN' }),
    );
    await expect(
      admin.query('UPDATE org_unit SET parent_id=$1 WHERE id=$2', [
        faculty,
        anchored,
      ]),
    ).rejects.toThrow('reconciliation');
  });

  it('rejects a course move that would carry offerings or leave the delegated scope', async () => {
    const movable = await seedCourse(admin, {
      departmentId: otherDepartment,
      code: `CRS-${short()}`,
    });
    await seedOffering(admin, {
      courseId: movable,
      termId: await seedAcademicTerm(admin, {
        code: `T-${short()}`,
        startsAt: new Date(Date.UTC(2027, 0, 5)),
        endsAt: new Date(Date.UTC(2027, 5, 5)),
      }),
      orgUnitId: otherDepartment,
    });
    await expect(
      admin.query('UPDATE course SET department_id=$1 WHERE id=$2', [
        department,
        movable,
      ]),
    ).rejects.toThrow('cannot change department');
    const empty = await seedCourse(admin, {
      departmentId: otherDepartment,
      code: `CRS-${short()}`,
    });
    // Moving the course needs authority over the destination department too; the
    // registrar's university-wide test grant covers that, so this succeeds.
    expect(
      (
        await registrar.post(`${root}/courses/${empty}/update`, {
          departmentId: department,
          expectedVersion: '0',
        })
      ).status,
    ).toBe(201);
    // A faculty-scoped registrar cannot pull a course out of its own department.
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
      [registrar.userId],
    );
    await seedCatalogAuthority(admin, {
      userId: registrar.userId,
      scopeType: 'ORG_UNIT',
      scopeId: department,
    });
    expect(
      (
        await registrar.post(`${root}/courses/${empty}/update`, {
          departmentId: otherDepartment,
          expectedVersion: '1',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await admin.query('SELECT department_id FROM course WHERE id=$1', [
          empty,
        ])
      ).rows[0].department_id,
    ).toBe(department);
  });

  it('rolls the whole mutation back when its mandatory audit write fails', async () => {
    await admin.query(
      "CREATE FUNCTION catalog_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='offering.created' THEN RAISE EXCEPTION 'synthetic catalog audit failure'; END IF; RETURN NEW; END $$",
    );
    await admin.query(
      'CREATE TRIGGER catalog_test_failure BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION catalog_test_failure()',
    );
    const courseId = (
      await registrar.post(`${root}/courses`, {
        departmentId: department,
        code: `CRS-${short()}`,
        title: 'Synthetic audited course',
      })
    ).body.id;
    const termId = (await createTerm()).id;
    let offeringId: string;
    try {
      expect(
        (
          await registrar.post(`${root}/offerings`, {
            courseId,
            termId,
            sectionCode: 'A',
          })
        ).status,
      ).toBe(500);
    } finally {
      await admin.query(
        'DROP TRIGGER catalog_test_failure ON audit_event; DROP FUNCTION catalog_test_failure()',
      );
    }
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM offering WHERE course_id=$1',
          [courseId],
        )
      ).rows[0].count,
    ).toBe(0);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM permission_offering projection WHERE projection.id IN (SELECT id FROM offering) AND NOT EXISTS (SELECT 1 FROM offering WHERE offering.id = projection.id)',
        )
      ).rows[0].count,
    ).toBe(0);
    offeringId = (
      await registrar.post(`${root}/offerings`, {
        courseId,
        termId,
        sectionCode: 'A',
      })
    ).body.id;
    expect(offeringId).toBeTruthy();
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM offering WHERE id=$1',
          [offeringId],
        )
      ).rows[0].count,
    ).toBe(1);
  });

  it('recursively binds an offering to the department of its catalog course', async () => {
    const termId = await seedAcademicTerm(admin, {
      code: `T-${short()}`,
      startsAt: new Date(Date.UTC(2027, 0, 5)),
      endsAt: new Date(Date.UTC(2027, 5, 5)),
    });
    const courseId = await seedCourse(admin, {
      departmentId: department,
      code: `CRS-${short()}`,
    });
    const foreignProjection = randomUUID();
    await admin.query(
      'INSERT INTO permission_offering(id,org_unit_id) VALUES ($1,$2)',
      [foreignProjection, otherDepartment],
    );
    await expect(
      admin.query(
        'INSERT INTO offering(id,permission_offering_id,course_id,term_id,org_unit_id,section_code) VALUES ($1,$1,$2,$3,$4,$5)',
        [foreignProjection, courseId, termId, otherDepartment, 'A'],
      ),
    ).rejects.toThrow('department of its catalog course');
    const orphan = randomUUID();
    await expect(
      admin.query(
        'INSERT INTO offering(id,permission_offering_id,course_id,term_id,org_unit_id,section_code) VALUES ($1,$1,$2,$3,$4,$5)',
        [orphan, courseId, termId, department, 'A'],
      ),
    ).rejects.toThrow();
  });

  it('keeps an offering organization snapshot immutable and the projection in step', async () => {
    const termId = await seedAcademicTerm(admin, {
      code: `T-${short()}`,
      startsAt: new Date(Date.UTC(2027, 0, 5)),
      endsAt: new Date(Date.UTC(2027, 5, 5)),
    });
    const offeringId = await seedOffering(admin, {
      courseId: await seedCourse(admin, {
        departmentId: department,
        code: `CRS-${short()}`,
      }),
      termId,
      orgUnitId: department,
    });
    await expect(
      admin.query('UPDATE offering SET org_unit_id=$1 WHERE id=$2', [
        otherDepartment,
        offeringId,
      ]),
    ).rejects.toThrow('immutable');
    await expect(
      admin.query('UPDATE permission_offering SET org_unit_id=$1 WHERE id=$2', [
        otherDepartment,
        offeringId,
      ]),
    ).rejects.toThrow('scope reconciliation');
    expect(
      (
        await admin.query('SELECT org_unit_id FROM offering WHERE id=$1', [
          offeringId,
        ])
      ).rows[0].org_unit_id,
    ).toBe(department);
  });

  it('authorizes an offering-scoped lifecycle grant without widening it to its department', async () => {
    const termId = await seedAcademicTerm(admin, {
      code: `T-${short()}`,
      startsAt: new Date(Date.UTC(2027, 0, 5)),
      endsAt: new Date(Date.UTC(2027, 5, 5)),
      status: 'ACTIVE',
    });
    const offeringId = await seedOffering(admin, {
      courseId: await seedCourse(admin, {
        departmentId: otherDepartment,
        code: `CRS-${short()}`,
      }),
      termId,
      orgUnitId: otherDepartment,
      sectionCode: 'A',
    });
    // The registrar's before-each grant is university-wide and would mask this
    // case, so it is revoked and replaced by one offering-scoped assignment.
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
      [registrar.userId],
    );
    await seedCatalogAuthority(admin, {
      userId: registrar.userId,
      scopeType: 'OFFERING',
      scopeId: offeringId,
      actions: ['offering.read', 'offering.lifecycle'],
    });
    expect(
      (
        await registrar.post(`${root}/offerings/${offeringId}/lifecycle`, {
          to: 'OPEN',
          expectedVersion: '0',
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await admin.query(
          "SELECT status FROM offering WHERE id=$1 AND status='OPEN'",
          [offeringId],
        )
      ).rows.length,
    ).toBe(1);
    // The offering scope is not a department scope: a sibling offering in the
    // same department stays inaccessible, as does catalog creation there.
    const siblingId = await seedOffering(admin, {
      courseId: await seedCourse(admin, {
        departmentId: otherDepartment,
        code: `CRS-${short()}`,
      }),
      termId,
      orgUnitId: otherDepartment,
      sectionCode: 'B',
    });
    expect(
      (
        await registrar.post(`${root}/offerings/${siblingId}/lifecycle`, {
          to: 'OPEN',
          expectedVersion: '0',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await registrar.post(`${root}/courses`, {
          departmentId: otherDepartment,
          code: `CRS-${short()}`,
          title: 'Synthetic out-of-offering course',
        })
      ).status,
    ).toBe(403);
    // Listing the management catalog needs registry read scope; an offering-scoped
    // lifecycle grant is not one, so the page denies rather than showing a
    // department it was never granted.
    await registrar.browser.get(root).expect(403);
    expect(
      (
        await admin.query('SELECT status FROM offering WHERE id=$1', [
          siblingId,
        ])
      ).rows[0].status,
    ).toBe('DRAFT');
  });

  it('rejects term lifecycle changes outside the reviewed state machine', async () => {
    const created = await createTerm();
    expect(
      (
        await registrar.post(`${root}/terms/${created.id}/update`, {
          status: 'CLOSED',
          expectedVersion: String(created.version),
        })
      ).status,
    ).toBe(409);
    const active = await registrar.post(`${root}/terms/${created.id}/update`, {
      status: 'ACTIVE',
      expectedVersion: String(created.version),
    });
    expect(active.status).toBe(201);
    expect(
      (
        await registrar.post(`${root}/terms/${created.id}/update`, {
          status: 'PLANNED',
          expectedVersion: String(active.body.version),
        })
      ).status,
    ).toBe(409);
    await expect(
      admin.query("UPDATE academic_term SET status='PLANNED' WHERE id=$1", [
        created.id,
      ]),
    ).rejects.toThrow('Invalid academic term lifecycle transition');
  });
});
