import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { generateSync } from 'otplib';
import { previousTotpEpoch } from '../helpers/totp';
import { createApplication } from '../../src/create-app';
import { readEnvironment } from '../../src/environment';
import { tokenDigest } from '../../src/invitation-crypto';
import { lookupBudget } from '../../src/membership-policy';
import { seedAcademicTerm, seedCourse, seedOrgUnit } from '../helpers/catalog';
import {
  seedMembershipAuthority,
  seedMembershipOffering,
  seedTeachingRole,
} from '../helpers/membership';

const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';
const root = '/api/memberships';

describe('enrollment and teaching assignment through HTTP and real PostgreSQL', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let registrar: Awaited<ReturnType<typeof actor>>;
  let outsider: Awaited<ReturnType<typeof actor>>;
  let student: Awaited<ReturnType<typeof actor>>;
  let instructor: Awaited<ReturnType<typeof actor>>;
  let university: string;
  let faculty: string;
  let otherFaculty: string;
  let department: string;
  let otherDepartment: string;
  let termId: string;

  beforeAll(async () => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable database required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    runtime = await createApplication();
    // Other suites share the address throttle and not all of them clear it.
    await admin.query('DELETE FROM identity_attempt');
    registrar = await actor('Synthetic registrar');
    outsider = await actor('Synthetic unrelated registrar');
    student = await actor('Synthetic student');
    instructor = await actor('Synthetic instructor');
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM identity_attempt');
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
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
    termId = await seedAcademicTerm(admin, {
      code: `T-${short()}`,
      startsAt: new Date(Date.UTC(2027, 8, 1, 8, 0, 0)),
      endsAt: new Date(Date.UTC(2027, 11, 20, 18, 0, 0)),
    });
    await seedMembershipAuthority(admin, {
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
    const email = `membership-${userId}@example.invalid`;
    const token = randomBytes(32).toString('base64url');
    await admin.query('INSERT INTO person(id,display_name) VALUES ($1,$2)', [
      personId,
      name,
    ]);
    await admin.query(
      'INSERT INTO user_account(id,person_id,email_canonical) VALUES ($1,$2,$3)',
      [userId, personId, email],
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
    return { userId, personId, email, browser, post };
  }

  async function offering(
    input: {
      departmentId?: string;
      status?: 'DRAFT' | 'OPEN' | 'CLOSED' | 'ARCHIVED';
    } = {},
  ) {
    const created = await seedMembershipOffering(admin, {
      departmentId: input.departmentId ?? department,
      termId,
      courseCode: `CRS-${short()}`,
      status: input.status ?? 'OPEN',
    });
    return created.offeringId;
  }

  /**
   * A reading resource plus the student/instructor grant pair the permission
   * probe needs. The membership relationship is what later makes it reachable,
   * so this is the seam that proves withdrawal and revocation bite immediately.
   */
  async function readable(input: {
    offeringId: string;
    role: 'student' | 'instructor';
    kind: 'learning' | 'grade';
    recipient: { userId: string; personId: string };
  }) {
    const resourceId = randomUUID();
    await admin.query(
      'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT (code) DO NOTHING',
      [randomUUID(), input.role],
    );
    // A duplicate live assignment for the same role and offering is refused by
    // the partial dedup index, so this fixture reuses an existing one instead of
    // racing a second copy when the test has already staffed the offering.
    await admin.query(
      "INSERT INTO role_assignment(id,user_id,role_id,scope_type,offering_id,valid_from) VALUES ($1,$2,(SELECT id FROM role WHERE code=$3),'OFFERING',$4,clock_timestamp()) ON CONFLICT DO NOTHING",
      [randomUUID(), input.recipient.userId, input.role, input.offeringId],
    );
    const assignmentId = (
      await admin.query(
        "SELECT assignment.id FROM role_assignment assignment JOIN role ON role.id=assignment.role_id WHERE assignment.user_id=$1 AND role.code=$2 AND assignment.scope_type='OFFERING' AND assignment.offering_id=$3 AND assignment.revoked_at IS NULL",
        [input.recipient.userId, input.role, input.offeringId],
      )
    ).rows[0].id as string;
    await admin.query(
      'INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [randomUUID(), assignmentId, `${input.kind}.read`, input.kind],
    );
    // A grade resource must name an owner; a learning resource must not, so the
    // student case passes NULL and the instructor case is owned by the student.
    await admin.query(
      'INSERT INTO permission_resource(id,offering_id,owner_person_id,kind,label,published,clean) VALUES ($1,$2,$3,$4,$5,true,true)',
      [
        resourceId,
        input.offeringId,
        input.kind === 'grade' ? student.personId : null,
        input.kind,
        `Synthetic ${input.kind}`,
      ],
    );
    return resourceId;
  }

  async function enroll(offeringId: string, email: string, by = registrar) {
    return by.post(`${root}/offerings/${offeringId}/enrollments`, { email });
  }

  async function assign(
    offeringId: string,
    email: string,
    duty = 'INSTRUCTOR',
    by = registrar,
  ) {
    return by.post(`${root}/offerings/${offeringId}/teaching`, { email, duty });
  }

  async function count(sql: string, values: unknown[] = []) {
    return (await admin.query(sql, values)).rows[0].count as number;
  }

  it('runs the complete allowed enrollment and teaching flow with transactional audit', async () => {
    const offeringId = await offering();

    const created = await enroll(offeringId, student.email);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      offeringId,
      userId: student.userId,
      status: 'ENROLLED',
      version: 0,
    });

    const roster = await registrar.browser
      .get(`${root}/offerings/${offeringId}`)
      .expect(200);
    expect(roster.body).toMatchObject({ syntheticOnly: true });
    expect(roster.body.enrollments).toContainEqual(
      expect.objectContaining({
        userId: student.userId,
        email: student.email,
        state: 'ENROLLED',
      }),
    );
    expect(roster.body.teaching).toEqual([]);

    expect((await enroll(offeringId, student.email)).status).toBe(409);

    await seedTeachingRole(admin, {
      userId: instructor.userId,
      role: 'instructor',
      scopeType: 'OFFERING',
      scopeId: offeringId,
    });
    const assigned = await assign(offeringId, instructor.email);
    expect(assigned.status).toBe(201);
    expect(assigned.body).toMatchObject({
      offeringId,
      userId: instructor.userId,
      duty: 'INSTRUCTOR',
      version: 0,
    });
    expect((await assign(offeringId, instructor.email)).status).toBe(409);
    // The same person cannot hold two live duties on one delivery, and a duty the
    // person holds no reviewed role for is refused rather than granted.
    expect(
      (await assign(offeringId, instructor.email, 'TEACHING_ASSISTANT')).status,
    ).toBe(403);

    const staffed = await registrar.browser
      .get(`${root}/offerings/${offeringId}`)
      .expect(200);
    expect(staffed.body.teaching).toContainEqual(
      expect.objectContaining({
        userId: instructor.userId,
        duty: 'INSTRUCTOR',
        state: 'ASSIGNED',
      }),
    );

    const withdrawn = await registrar.post(
      `${root}/offerings/${offeringId}/enrollments/${created.body.id}/withdraw`,
      { expectedVersion: '0' },
    );
    expect(withdrawn.status).toBe(201);
    expect(withdrawn.body).toMatchObject({
      id: created.body.id,
      status: 'WITHDRAWN',
      version: 1,
    });
    expect(withdrawn.body.withdrawnAt).toMatch(/Z$/);
    expect(
      (
        await registrar.post(
          `${root}/offerings/${offeringId}/enrollments/${created.body.id}/withdraw`,
          { expectedVersion: '1' },
        )
      ).status,
    ).toBe(409);

    const revoked = await registrar.post(
      `${root}/offerings/${offeringId}/teaching/${assigned.body.id}/revoke`,
      { expectedVersion: '0' },
    );
    expect(revoked.status).toBe(201);
    expect(revoked.body).toMatchObject({ revokedAt: expect.any(String) });
    expect(revoked.body.version).toBe(1);

    const filtered = await registrar.browser
      .get(`${root}/offerings/${offeringId}?status=WITHDRAWN`)
      .expect(200);
    expect(
      filtered.body.enrollments.map((row: { id: string }) => row.id),
    ).toEqual([created.body.id]);

    // Re-enrolling after withdrawal is a new historical row, never a resurrection.
    const again = await enroll(offeringId, student.email);
    expect(again.status).toBe(201);
    expect(again.body.id).not.toBe(created.body.id);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM enrollment WHERE offering_id=$1',
        [offeringId],
      ),
    ).toBe(2);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM permission_relationship WHERE offering_id=$1',
        [offeringId],
      ),
    ).toBe(3);

    const audit = await admin.query(
      'SELECT action,outcome FROM audit_event WHERE target_id = ANY($1::uuid[]) ORDER BY action',
      [[created.body.id, assigned.body.id, again.body.id]],
    );
    expect(audit.rows.map((row: { action: string }) => row.action)).toEqual(
      expect.arrayContaining([
        'enrollment.enrolled',
        'enrollment.withdrawn',
        'teaching.assigned',
        'teaching.revoked',
      ]),
    );
    expect(
      audit.rows.every((row: { outcome: string }) => row.outcome === 'success'),
    ).toBe(true);
  });

  it('requires MFA, session CSRF, the exact origin and strict bounded input', async () => {
    const offeringId = await offering();
    await request(runtime.application.getHttpServer())
      .get(`${root}/offerings/${offeringId}`)
      .expect(403);
    await registrar.browser
      .post(`${root}/offerings/${offeringId}/enrollments`)
      .set('origin', origin)
      .send({ email: student.email })
      .expect(403);
    await registrar.browser
      .post(`${root}/offerings/${offeringId}/enrollments`)
      .set('origin', 'http://attacker.invalid')
      .set('x-csrf-token', 'synthetic')
      .send({ email: student.email })
      .expect(403);

    for (const body of [
      { email: student.email, privileged: true },
      { email: 'not-an-address' },
      { email: `${'x'.repeat(250)}@example.invalid` },
      { email: student.email, duty: 'INSTRUCTOR' },
      {},
    ])
      expect(
        (
          await registrar.post(
            `${root}/offerings/${offeringId}/enrollments`,
            body,
          )
        ).status,
      ).toBe(400);

    for (const body of [
      { email: instructor.email },
      { email: instructor.email, duty: 'PROFESSOR' },
      { email: instructor.email, duty: 'INSTRUCTOR', scope: 'UNIVERSITY' },
    ])
      expect(
        (await registrar.post(`${root}/offerings/${offeringId}/teaching`, body))
          .status,
      ).toBe(400);

    await registrar.browser
      .get(`${root}/offerings/${offeringId}?status=BOGUS`)
      .expect(400);
    await registrar.browser
      .get(`${root}/offerings/${offeringId}?limit=0`)
      .expect(400);
    await registrar.browser
      .get(`${root}/offerings/${offeringId}?status=ENROLLED&limit=1000`)
      .expect(400);
    await registrar.browser
      .get(`${root}/offerings/${offeringId}?after=cursor`)
      .expect(400);
    await registrar.browser.get(`${root}/offerings/not-a-uuid`).expect(400);
    expect(
      (
        await registrar.post(
          `${root}/offerings/${offeringId}/enrollments/not-a-uuid/withdraw`,
          { expectedVersion: '0' },
        )
      ).status,
    ).toBe(400);
    // There is no route that lists accounts or resolves an address to an account.
    await registrar.browser.get(`${root}/accounts`).expect(404);
    await registrar.browser
      .get(`${root}/lookup?email=${student.email}`)
      .expect(404);
  });

  it('denies actors without membership authority, cross-scope registrars and unrelated resource kinds', async () => {
    const offeringId = await offering();
    await outsider.browser.get(`${root}`).expect(200);
    await outsider.browser.get(`${root}/offerings/${offeringId}`).expect(403);
    expect((await enroll(offeringId, student.email, outsider)).status).toBe(
      403,
    );
    expect(
      (await assign(offeringId, instructor.email, 'INSTRUCTOR', outsider))
        .status,
    ).toBe(403);

    // A faculty-scoped registrar of the other faculty owns neither this offering
    // nor its department.
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
      [registrar.userId],
    );
    await seedMembershipAuthority(admin, {
      userId: registrar.userId,
      scopeType: 'ORG_UNIT',
      scopeId: otherFaculty,
    });
    await registrar.browser.get(`${root}/offerings/${offeringId}`).expect(403);
    expect((await enroll(offeringId, student.email)).status).toBe(403);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM enrollment WHERE offering_id=$1',
        [offeringId],
      ),
    ).toBe(0);

    // An offering-scoped grant covers one delivery, not its sibling.
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
      [registrar.userId],
    );
    await seedMembershipAuthority(admin, {
      userId: registrar.userId,
      scopeType: 'OFFERING',
      scopeId: offeringId,
    });
    const sibling = await offering();
    await registrar.browser.get(`${root}/offerings/${offeringId}`).expect(200);
    expect((await enroll(offeringId, student.email)).status).toBe(201);
    await registrar.browser.get(`${root}/offerings/${sibling}`).expect(403);
    expect((await enroll(sibling, student.email)).status).toBe(403);

    // A catalog-kind grant for the same action is not membership authority, and a
    // membership-kind grant on a role the catalog does not make eligible for the
    // action still authorizes nothing.
    for (const role of ['registrar', 'student', 'instructor', 'auditor']) {
      const target = await offering();
      await admin.query(
        'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
        [outsider.userId],
      );
      await admin.query(
        'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT (code) DO NOTHING',
        [randomUUID(), role],
      );
      const assignmentId = randomUUID();
      await admin.query(
        "INSERT INTO role_assignment(id,user_id,role_id,scope_type,valid_from) VALUES ($1,$2,(SELECT id FROM role WHERE code=$3),'UNIVERSITY',clock_timestamp())",
        [assignmentId, outsider.userId, role],
      );
      await admin.query(
        "INSERT INTO permission_grant(id,assignment_id,action,resource_kind) VALUES ($1,$2,'enrollment.enroll','catalog')",
        [randomUUID(), assignmentId],
      );
      expect((await enroll(target, student.email, outsider)).status).toBe(403);
      await admin.query(
        "UPDATE permission_grant SET resource_kind='membership' WHERE assignment_id=$1",
        [assignmentId],
      );
      expect((await enroll(target, student.email, outsider)).status).toBe(
        ['registrar', 'academic_manager'].includes(role) ? 201 : 403,
      );
      await admin.query('DELETE FROM permission_grant WHERE assignment_id=$1', [
        assignmentId,
      ]);
    }
  });

  it('denies student self-enrollment and instructor enrollment changes', async () => {
    const offeringId = await offering();
    expect((await enroll(offeringId, student.email, student)).status).toBe(403);
    expect(
      (
        await student.post(`${root}/offerings/${offeringId}/enrollments`, {
          email: student.email,
        })
      ).status,
    ).toBe(403);
    await student.browser.get(`${root}/offerings/${offeringId}`).expect(403);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM enrollment WHERE offering_id=$1',
        [offeringId],
      ),
    ).toBe(0);

    // An instructor with a reviewed teaching role and a real teaching record
    // still cannot change who is enrolled.
    const enrolled = await enroll(offeringId, student.email);
    expect(enrolled.status).toBe(201);
    await seedTeachingRole(admin, {
      userId: instructor.userId,
      role: 'instructor',
      scopeType: 'OFFERING',
      scopeId: offeringId,
    });
    expect((await assign(offeringId, instructor.email)).status).toBe(201);
    expect((await enroll(offeringId, student.email, instructor)).status).toBe(
      403,
    );
    expect(
      (
        await instructor.post(
          `${root}/offerings/${offeringId}/enrollments/${enrolled.body.id}/withdraw`,
          { expectedVersion: '0' },
        )
      ).status,
    ).toBe(403);
    expect(
      (await assign(offeringId, instructor.email, 'INSTRUCTOR', instructor))
        .status,
    ).toBe(403);
    expect(
      (
        await admin.query('SELECT status FROM enrollment WHERE id=$1', [
          enrolled.body.id,
        ])
      ).rows[0].status,
    ).toBe('ENROLLED');
  });

  it('rejects duplicate and cross-offering joins, identity changes and deletion at the database', async () => {
    const offeringId = await offering();
    const other = await offering({ status: 'OPEN' });
    const created = await enroll(offeringId, student.email);
    expect(created.status).toBe(201);

    // Duplicate live membership of the same offering is refused by the partial
    // unique index even when a caller writes the academic table directly.
    await expect(
      admin.query(
        'INSERT INTO enrollment(id,relationship_id,offering_id,user_id,person_id,changed_by) VALUES ($1,$2,$3,$4,$5,$6)',
        [
          randomUUID(),
          randomUUID(),
          offeringId,
          student.userId,
          student.personId,
          registrar.userId,
        ],
      ),
    ).rejects.toThrow(/duplicate key/);
    const live = (
      await admin.query('SELECT relationship_id FROM enrollment WHERE id=$1', [
        created.body.id,
      ])
    ).rows[0].relationship_id as string;
    await expect(
      admin.query(
        "INSERT INTO permission_relationship(id,person_id,offering_id,kind) VALUES ($1,$2,$3,'ENROLLMENT')",
        [randomUUID(), student.personId, offeringId],
      ),
    ).rejects.toThrow(/duplicate key/);

    // A row cannot borrow another offering's relationship: the composite foreign
    // key requires the relationship to belong to this very person and offering.
    await expect(
      admin.query(
        'INSERT INTO enrollment(id,relationship_id,offering_id,user_id,person_id,changed_by) VALUES ($1,$2,$3,$4,$5,$6)',
        [
          randomUUID(),
          live,
          other,
          student.userId,
          student.personId,
          registrar.userId,
        ],
      ),
    ).rejects.toThrow();
    // Nor can it pair an account with somebody else's person.
    await expect(
      admin.query(
        'INSERT INTO enrollment(id,relationship_id,offering_id,user_id,person_id,changed_by) VALUES ($1,$2,$3,$4,$5,$6)',
        [
          randomUUID(),
          randomUUID(),
          other,
          instructor.userId,
          student.personId,
          registrar.userId,
        ],
      ),
    ).rejects.toThrow();
    // Identity and offering are immutable once written.
    await expect(
      admin.query('UPDATE enrollment SET offering_id=$1 WHERE id=$2', [
        other,
        created.body.id,
      ]),
    ).rejects.toThrow('immutable');
    await expect(
      admin.query('UPDATE enrollment SET user_id=$1 WHERE id=$2', [
        instructor.userId,
        created.body.id,
      ]),
    ).rejects.toThrow('immutable');
    // History is never deleted.
    await expect(
      admin.query('DELETE FROM enrollment WHERE id=$1', [created.body.id]),
    ).rejects.toThrow('cannot be deleted');
    await expect(
      admin.query('DELETE FROM permission_relationship WHERE id=$1', [live]),
    ).rejects.toThrow(/foreign key|violates/);

    // The projection cannot be moved to another kind while an academic record
    // depends on it, so authority cannot be rewired without the record.
    await expect(
      admin.query(
        "UPDATE permission_relationship SET kind='TEACHING' WHERE id=$1",
        [live],
      ),
    ).rejects.toThrow('bound to an academic record');
    await expect(
      admin.query(
        'UPDATE permission_relationship SET person_id=$1 WHERE id=$2',
        [instructor.personId, live],
      ),
    ).rejects.toThrow('immutable');

    await seedTeachingRole(admin, {
      userId: instructor.userId,
      role: 'instructor',
      scopeType: 'OFFERING',
      scopeId: offeringId,
    });
    const assigned = await assign(offeringId, instructor.email);
    expect(assigned.status).toBe(201);
    await expect(
      admin.query('DELETE FROM teaching_assignment WHERE id=$1', [
        assigned.body.id,
      ]),
    ).rejects.toThrow('cannot be deleted');
    await expect(
      admin.query(
        "UPDATE teaching_assignment SET duty='COORDINATOR' WHERE id=$1",
        [assigned.body.id],
      ),
    ).rejects.toThrow('immutable');
  });

  it('refuses scope expansion and self-grant for the acting administrator', async () => {
    const offeringId = await offering();
    // A registrar is not allowed to enroll or staff themselves, even holding the
    // reviewed role: self-service membership would be an unreviewed access grant.
    expect((await enroll(offeringId, registrar.email)).status).toBe(403);
    await seedTeachingRole(admin, {
      userId: registrar.userId,
      role: 'instructor',
      scopeType: 'OFFERING',
      scopeId: offeringId,
    });
    expect((await assign(offeringId, registrar.email)).status).toBe(403);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM enrollment WHERE offering_id=$1',
        [offeringId],
      ),
    ).toBe(0);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM teaching_assignment WHERE offering_id=$1',
        [offeringId],
      ),
    ).toBe(0);

    // Delegating enrollment authority to a student or instructor account does not
    // widen who may administer membership.
    for (const recipient of [student, instructor]) {
      await admin.query(
        'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
        [recipient.userId],
      );
      await seedMembershipAuthority(admin, {
        userId: recipient.userId,
        role: 'academic_manager',
        scopeType: 'UNIVERSITY',
      });
      await admin.query(
        "UPDATE role_assignment SET role_id=(SELECT id FROM role WHERE code='student') WHERE user_id=$1 AND revoked_at IS NULL",
        [recipient.userId],
      );
      expect((await enroll(offeringId, student.email, recipient)).status).toBe(
        403,
      );
    }
  });

  it('denies a withdrawn student on the very next protected request without relogin', async () => {
    const offeringId = await offering();
    const resourceId = await readable({
      offeringId,
      role: 'student',
      kind: 'learning',
      recipient: student,
    });
    const created = await enroll(offeringId, student.email);
    expect(created.status).toBe(201);
    await student.browser
      .get(`/api/permission-probe/resources/${resourceId}`)
      .expect(200);

    const withdrawn = await registrar.post(
      `${root}/offerings/${offeringId}/enrollments/${created.body.id}/withdraw`,
      { expectedVersion: '0' },
    );
    expect(withdrawn.status).toBe(201);

    // No relogin and no new token: the same session is refused immediately.
    await student.browser
      .get(`/api/permission-probe/resources/${resourceId}`)
      .expect(403);
    expect(
      (
        await admin.query(
          "SELECT revoked_at FROM permission_relationship WHERE person_id=$1 AND offering_id=$2 AND kind='ENROLLMENT' AND revoked_at IS NOT NULL",
          [student.personId, offeringId],
        )
      ).rows.length,
    ).toBe(1);
    // And the student cannot undo it: they hold no membership action at all.
    expect((await enroll(offeringId, student.email, student)).status).toBe(403);
  });

  it('denies a removed instructor on the very next protected request without relogin', async () => {
    const offeringId = await offering();
    const resourceId = await readable({
      offeringId,
      role: 'instructor',
      kind: 'grade',
      recipient: instructor,
    });
    await seedTeachingRole(admin, {
      userId: instructor.userId,
      role: 'instructor',
      scopeType: 'OFFERING',
      scopeId: offeringId,
    });
    const assigned = await assign(offeringId, instructor.email);
    expect(assigned.status).toBe(201);
    await instructor.browser
      .get(`/api/permission-probe/resources/${resourceId}`)
      .expect(200);

    const revoked = await registrar.post(
      `${root}/offerings/${offeringId}/teaching/${assigned.body.id}/revoke`,
      { expectedVersion: '0' },
    );
    expect(revoked.status).toBe(201);
    await instructor.browser
      .get(`/api/permission-probe/resources/${resourceId}`)
      .expect(403);

    // The reviewed role assignment is untouched: only the offering membership was
    // revoked, so removing a duty never silently strips institution-wide roles.
    expect(
      await count(
        "SELECT count(*)::int AS count FROM role_assignment a JOIN role r ON r.id=a.role_id WHERE a.user_id=$1 AND r.code='instructor' AND a.revoked_at IS NULL",
        [instructor.userId],
      ),
    ).toBe(1);
  });

  it('allows exactly one of two concurrent conflicting membership changes', async () => {
    const offeringId = await offering();
    const results = await Promise.all([
      enroll(offeringId, student.email),
      enroll(offeringId, student.email),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM enrollment WHERE offering_id=$1',
        [offeringId],
      ),
    ).toBe(1);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM permission_relationship WHERE offering_id=$1',
        [offeringId],
      ),
    ).toBe(1);

    const enrolled = results.find((result) => result.status === 201)!;
    const withdrawals = await Promise.all([
      registrar.post(
        `${root}/offerings/${offeringId}/enrollments/${enrolled.body.id}/withdraw`,
        { expectedVersion: '0' },
      ),
      registrar.post(
        `${root}/offerings/${offeringId}/enrollments/${enrolled.body.id}/withdraw`,
        { expectedVersion: '0' },
      ),
    ]);
    expect(withdrawals.map((result) => result.status).sort()).toEqual([
      201, 409,
    ]);
    expect(
      (
        await admin.query('SELECT status,version FROM enrollment WHERE id=$1', [
          enrolled.body.id,
        ])
      ).rows[0],
    ).toMatchObject({ status: 'WITHDRAWN', version: 1 });
    expect(
      await count(
        "SELECT count(*)::int AS count FROM audit_event WHERE target_id=$1 AND action='enrollment.withdrawn' AND outcome='success'",
        [enrolled.body.id],
      ),
    ).toBe(1);

    await seedTeachingRole(admin, {
      userId: instructor.userId,
      role: 'instructor',
      scopeType: 'OFFERING',
      scopeId: offeringId,
    });
    const staffing = await Promise.all([
      assign(offeringId, instructor.email),
      assign(offeringId, instructor.email),
    ]);
    expect(staffing.map((result) => result.status).sort()).toEqual([201, 409]);
  });

  it('rolls the whole mutation back when its mandatory audit write fails', async () => {
    const offeringId = await offering();
    await seedTeachingRole(admin, {
      userId: instructor.userId,
      role: 'instructor',
      scopeType: 'OFFERING',
      scopeId: offeringId,
    });
    await admin.query(
      "CREATE FUNCTION membership_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action IN ('enrollment.enrolled','teaching.assigned') THEN RAISE EXCEPTION 'synthetic membership audit failure'; END IF; RETURN NEW; END $$",
    );
    await admin.query(
      'CREATE TRIGGER membership_test_failure BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION membership_test_failure()',
    );
    try {
      expect((await enroll(offeringId, student.email)).status).toBe(500);
      expect((await assign(offeringId, instructor.email)).status).toBe(500);
    } finally {
      await admin.query(
        'DROP TRIGGER membership_test_failure ON audit_event; DROP FUNCTION membership_test_failure()',
      );
    }
    expect(
      await count(
        'SELECT count(*)::int AS count FROM enrollment WHERE offering_id=$1',
        [offeringId],
      ),
    ).toBe(0);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM teaching_assignment WHERE offering_id=$1',
        [offeringId],
      ),
    ).toBe(0);
    // The projection row is written by the same trigger pair, so it must also be
    // absent: a rolled-back membership never leaves live authority behind.
    expect(
      await count(
        'SELECT count(*)::int AS count FROM permission_relationship WHERE offering_id=$1',
        [offeringId],
      ),
    ).toBe(0);

    // Withdrawal needs the same guarantee: status and revocation rise together.
    const created = await enroll(offeringId, student.email);
    expect(created.status).toBe(201);
    await admin.query(
      "CREATE FUNCTION membership_withdraw_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='enrollment.withdrawn' THEN RAISE EXCEPTION 'synthetic withdrawal audit failure'; END IF; RETURN NEW; END $$",
    );
    await admin.query(
      'CREATE TRIGGER membership_withdraw_failure BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION membership_withdraw_failure()',
    );
    try {
      expect(
        (
          await registrar.post(
            `${root}/offerings/${offeringId}/enrollments/${created.body.id}/withdraw`,
            { expectedVersion: '0' },
          )
        ).status,
      ).toBe(500);
    } finally {
      await admin.query(
        'DROP TRIGGER membership_withdraw_failure ON audit_event; DROP FUNCTION membership_withdraw_failure()',
      );
    }
    expect(
      (
        await admin.query('SELECT status,version FROM enrollment WHERE id=$1', [
          created.body.id,
        ])
      ).rows[0],
    ).toMatchObject({ status: 'ENROLLED', version: 0 });
    expect(
      await count(
        "SELECT count(*)::int AS count FROM permission_relationship WHERE person_id=$1 AND offering_id=$2 AND kind='ENROLLMENT' AND revoked_at IS NULL",
        [student.personId, offeringId],
      ),
    ).toBe(1);
  });

  it('cannot be used to enumerate accounts', async () => {
    const offeringId = await offering();
    // The view names only the actor's own memberships and reference offerings;
    // there is no account collection and no address in it at all.
    const view = await student.browser.get(root).expect(200);
    expect(Object.keys(view.body).sort()).toEqual([
      'enrollments',
      'manageable',
      'syntheticOnly',
      'teaching',
    ]);
    expect(view.body.manageable).toEqual([]);
    const serialized = JSON.stringify(view.body);
    expect(serialized).not.toContain(student.email);
    expect(serialized).not.toContain(registrar.email);
    for (const row of view.body.enrollments as Record<string, unknown>[])
      expect(Object.keys(row).sort()).toEqual([
        'courseCode',
        'enrolledAt',
        'id',
        'offeringId',
        'sectionCode',
        'status',
        'termCode',
        'version',
        'withdrawnAt',
      ]);
    // Every row is the acting student's own membership, never somebody else's.
    expect(
      await count(
        'SELECT count(*)::int AS count FROM enrollment WHERE person_id=$1',
        [student.personId],
      ),
    ).toBe((view.body.enrollments as unknown[]).length);

    // An exact address that has no account and an address whose account holds no
    // reviewed duty produce the same refusal. Without that, the staffing form
    // would answer "does this address have an account here?".
    const absent = await assign(offeringId, 'absent-account@example.invalid');
    const unqualified = await assign(offeringId, student.email);
    expect(absent.status).toBe(403);
    expect(unqualified.status).toBe(403);
    expect(absent.body).toEqual(unqualified.body);

    // Enrollment answers identically for an absent address and for the actor
    // themselves, so neither reveals an account.
    const unknown = await enroll(offeringId, 'absent-account@example.invalid');
    const self = await enroll(offeringId, registrar.email);
    expect(unknown.status).toBe(403);
    expect(self.status).toBe(403);
    expect(unknown.body).toEqual(self.body);

    // The roster can only show people already bound to this offering; somebody
    // with a live account but no membership of it never appears.
    const created = await enroll(offeringId, student.email);
    expect(created.status).toBe(201);
    const roster = await registrar.browser
      .get(`${root}/offerings/${offeringId}`)
      .expect(200);
    const body = JSON.stringify(roster.body);
    expect(body).toContain(student.email);
    expect(body).not.toContain(registrar.email);
    expect(body).not.toContain(outsider.email);
    expect(body).not.toContain(instructor.email);
    expect(
      roster.body.enrollments.every(
        (row: { userId: string }) => row.userId === student.userId,
      ),
    ).toBe(true);

    // An unknown offering is refused without saying whether it merely lacks
    // membership rows or does not exist at all.
    const missing = await registrar.browser.get(
      `${root}/offerings/${randomUUID()}`,
    );
    const sibling = await offering();
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
      [registrar.userId],
    );
    await seedMembershipAuthority(admin, {
      userId: registrar.userId,
      scopeType: 'OFFERING',
      scopeId: offeringId,
    });
    const outOfScope = await registrar.browser.get(
      `${root}/offerings/${sibling}`,
    );
    expect(missing.status).toBe(403);
    expect(outOfScope.status).toBe(403);
    expect(missing.body).toEqual(outOfScope.body);

    // Systematic probing is charged and eventually refused with a recorded
    // throttle event, so the form is not a cheap account namespace scanner.
    await admin.query('UPDATE identity_attempt SET attempts=$1', [
      lookupBudget.attempts + 1,
    ]);
    expect((await enroll(offeringId, student.email)).status).toBe(429);
    expect(
      await count(
        "SELECT count(*)::int AS count FROM audit_event WHERE action='membership.lookup.throttled' AND outcome='denied'",
      ),
    ).toBeGreaterThan(0);
  });

  it('keeps archived and draft offerings read-only for the state machine', async () => {
    const draft = await offering({ status: 'DRAFT' });
    expect((await enroll(draft, student.email)).status).toBe(409);
    // Staffing a draft is ordinary planning, so teaching is allowed there.
    await seedTeachingRole(admin, {
      userId: instructor.userId,
      role: 'instructor',
      scopeType: 'OFFERING',
      scopeId: draft,
    });
    const assigned = await assign(draft, instructor.email);
    expect(assigned.status).toBe(201);

    const archived = await offering({ status: 'ARCHIVED' });
    // Enrollment of an archived delivery is refused outright.
    expect((await enroll(archived, student.email)).status).toBe(409);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM enrollment WHERE offering_id=$1',
        [archived],
      ),
    ).toBe(0);

    // An archived delivery is a closed historical record: even a removal would
    // rewrite who took part in a completed term, so both forms of removal are
    // refused and the retained rows keep their authority.
    const closing = await offering({ status: 'OPEN' });
    const enrolled = await enroll(closing, student.email);
    expect(enrolled.status).toBe(201);
    await seedTeachingRole(admin, {
      userId: instructor.userId,
      role: 'instructor',
      scopeType: 'OFFERING',
      scopeId: closing,
    });
    const staffed = await assign(closing, instructor.email);
    expect(staffed.status).toBe(201);
    for (const to of ['CLOSED', 'ARCHIVED'])
      await admin.query('UPDATE offering SET status=$1 WHERE id=$2', [
        to,
        closing,
      ]);
    expect(
      (
        await registrar.post(
          `${root}/offerings/${closing}/enrollments/${enrolled.body.id}/withdraw`,
          { expectedVersion: '0' },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await registrar.post(
          `${root}/offerings/${closing}/teaching/${staffed.body.id}/revoke`,
          { expectedVersion: '0' },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await admin.query('SELECT status FROM enrollment WHERE id=$1', [
          enrolled.body.id,
        ])
      ).rows[0].status,
    ).toBe('ENROLLED');
    const roster = await registrar.browser
      .get(`${root}/offerings/${closing}`)
      .expect(200);
    expect(roster.body.offering).toMatchObject({
      status: 'ARCHIVED',
      withdrawable: false,
    });

    // A closed delivery still accepts both forms of removal.
    const closed = await offering({ status: 'CLOSED' });
    const kept = await enroll(closed, student.email);
    expect(kept.status).toBe(201);
    expect(
      (
        await registrar.post(
          `${root}/offerings/${closed}/enrollments/${kept.body.id}/withdraw`,
          { expectedVersion: '0' },
        )
      ).status,
    ).toBe(201);
  });
});
