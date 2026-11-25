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
  seedCourse,
  seedOffering,
  seedOrgUnit,
} from '../helpers/catalog';
import {
  eligibilityVersion,
  markPublished,
  seedAssignment,
  seedAssignmentAuthority,
  seedEnrollment,
  seedTeachingDuty,
} from '../helpers/assignments';

const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';
const root = '/api/assignments';

const dueAt = '2027-01-15T23:59:00.000Z';
const laterDueAt = '2027-01-22T23:59:00.000Z';

describe('assignments and per-student extensions through HTTP and real PostgreSQL', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let instructor: Awaited<ReturnType<typeof actor>>;
  let siblingInstructor: Awaited<ReturnType<typeof actor>>;
  let student: Awaited<ReturnType<typeof actor>>;
  let otherStudent: Awaited<ReturnType<typeof actor>>;
  let thirdStudent: Awaited<ReturnType<typeof actor>>;
  let outsider: Awaited<ReturnType<typeof actor>>;
  let university: string;
  let faculty: string;
  let otherFaculty: string;
  let department: string;
  let otherDepartment: string;
  let term: string;
  let offeringId: string;
  let siblingOfferingId: string;
  let foreignOfferingId: string;
  let studentEnrollmentId: string;
  let otherStudentEnrollmentId: string;

  beforeAll(async () => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable database required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    runtime = await createApplication();
    // Fixture accounts are created through the real activation endpoint, which is
    // throttled per source address. Every suite's actors share the loopback
    // address, so this suite clears the bucket before and after its own fixture
    // work: the throttle itself is covered elsewhere and is not what this file
    // is testing.
    await admin.query('DELETE FROM identity_attempt');
    instructor = await actor('Synthetic instructor');
    siblingInstructor = await actor('Synthetic sibling instructor');
    student = await actor('Synthetic student');
    otherStudent = await actor('Synthetic second student');
    thirdStudent = await actor('Synthetic third student');
    outsider = await actor('Synthetic outsider');

    // The organization hierarchy is structural, so this suite reuses whatever the
    // earlier suites already seeded rather than adding nodes: some listings are
    // bounded with `LIMIT 100`, and adding fixture organizations to a shared
    // catalogue would shift a bound that another suite's assertions depend on.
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
    const [firstFaculty, secondFaculty] = await twoFaculties(university);
    faculty = firstFaculty;
    otherFaculty = secondFaculty;
    department = await childOf(firstFaculty, 'DEPARTMENT');
    otherDepartment = await childOf(secondFaculty, 'DEPARTMENT');
    term = await seedAcademicTerm(admin, {
      code: `T-ASSIGN-${randomUUID().slice(0, 8).toUpperCase()}`,
      startsAt: new Date(Date.UTC(2027, 0, 5, 8, 0, 0)),
      endsAt: new Date(Date.UTC(2027, 5, 20, 18, 0, 0)),
    });
  });

  /** Two distinct faculties under the university, reusing seeded rows first. */
  async function twoFaculties(universityId: string) {
    const found = (
      await admin.query(
        "SELECT id FROM org_unit WHERE kind='FACULTY' AND parent_id=$1 ORDER BY id LIMIT 2",
        [universityId],
      )
    ).rows.map((row: { id: string }) => row.id) as string[];
    const created: string[] = [];
    while (found.length + created.length < 2)
      created.push(
        await seedOrgUnit(admin, {
          kind: 'FACULTY',
          parentId: universityId,
          code: `FAC-${short()}`,
          name: 'Synthetic Faculty of Assessment',
        }),
      );
    return [...found, ...created].slice(0, 2) as [string, string];
  }

  /** A department under a faculty, reusing a seeded row when one exists. */
  async function childOf(parentId: string, kind: 'DEPARTMENT') {
    const found = (
      await admin.query(
        'SELECT id FROM org_unit WHERE kind=$1 AND parent_id=$2 ORDER BY id LIMIT 1',
        [kind, parentId],
      )
    ).rows[0]?.id as string | undefined;
    return (
      found ??
      (await seedOrgUnit(admin, {
        kind,
        parentId,
        code: `DEP-${short()}`,
        name: 'Synthetic Department of Security',
      }))
    );
  }

  beforeEach(async () => {
    await admin.query('DELETE FROM identity_attempt');
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
    );
    await admin.query(
      'UPDATE permission_relationship SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
    );
    offeringId = await offering(department, 'A');
    siblingOfferingId = await offering(department, 'B');
    foreignOfferingId = await offering(otherDepartment, 'A');

    // A live teaching duty plus the exact assignment-kind grants, in offering A
    // only. The sibling and foreign deliveries are staffed for the instructor's
    // own account so every cross-offering denial is about scope, not absence.
    await staff(instructor, offeringId);
    await staff(instructor, siblingOfferingId);
    await staff(instructor, foreignOfferingId);
    await staff(siblingInstructor, siblingOfferingId);

    studentEnrollmentId = await enroll(student, offeringId);
    otherStudentEnrollmentId = await enroll(otherStudent, offeringId);
    await enroll(student, siblingOfferingId);
  });

  afterAll(async () => {
    // Leave the shared activation bucket as this suite found it, so a later
    // suite's fixture actors are not throttled by fixture setup rather than by
    // the behaviour it is testing.
    await admin?.query('DELETE FROM identity_attempt');
    await runtime?.close();
    await admin?.end();
  });

  function short() {
    return randomUUID().slice(0, 8).toUpperCase();
  }

  async function offering(departmentId: string, section: string) {
    return seedOffering(admin, {
      courseId: await seedCourse(admin, {
        departmentId,
        code: `CRS-${short()}`,
      }),
      termId: term,
      orgUnitId: departmentId,
      sectionCode: section,
      status: 'OPEN',
    });
  }

  /** Teaching duty plus the reviewed assignment/extension action grants. */
  async function staff(
    acting: Awaited<ReturnType<typeof actor>>,
    offering: string,
    actions?: readonly string[],
  ) {
    await seedTeachingDuty(admin, {
      userId: acting.userId,
      personId: acting.personId,
      offeringId: offering,
      changedBy: instructor.userId,
    });
    await seedAssignmentAuthority(admin, {
      userId: acting.userId,
      role: 'instructor',
      scopeType: 'OFFERING',
      scopeId: offering,
      actions,
    });
  }

  async function enroll(
    acting: Awaited<ReturnType<typeof actor>>,
    offering: string,
    status?: 'ENROLLED' | 'WITHDRAWN',
  ) {
    const id = await seedEnrollment(admin, {
      userId: acting.userId,
      personId: acting.personId,
      offeringId: offering,
      changedBy: instructor.userId,
      status,
    });
    await seedAssignmentAuthority(admin, {
      userId: acting.userId,
      role: 'student',
      scopeType: 'OFFERING',
      scopeId: offering,
      actions: ['assignment.read', 'extension.read'],
    });
    return id;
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
    const email = `assignment-${userId}@example.invalid`;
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

  async function create(
    acting: Awaited<ReturnType<typeof actor>> = instructor,
    overrides: Record<string, unknown> = {},
  ) {
    return acting.post(root, {
      offeringId,
      title: 'Synthetic coursework',
      instructions: 'Answer every question in the template.',
      dueAt,
      dueTimeZone: 'Europe/Berlin',
      maxScore: 100,
      ...overrides,
    });
  }

  async function count(sql: string, values: unknown[] = []) {
    return (await admin.query(sql, values)).rows[0].count as number;
  }

  it('runs the complete allowed assignment and extension flow with transactional audit', async () => {
    const created = await create();
    expect(created.status).toBe(201);
    const assignment = created.body;
    expect(assignment).toMatchObject({
      offeringId,
      title: 'Synthetic coursework',
      dueAt,
      dueTimeZone: 'Europe/Berlin',
      maxScore: 100,
      eligibilityVersion: 0,
      resultsPublished: false,
      version: 0,
    });
    // The instant stays UTC; the render names the declared zone.
    expect(assignment.dueDisplay).toContain('00:59');
    expect(assignment.dueDisplay).not.toContain('23:59');

    // A second assignment with the same instant but another zone renders
    // differently, proving the zone is applied rather than decorative.
    const cairo = await create(instructor, {
      title: 'Synthetic coursework (Cairo)',
      dueTimeZone: 'Africa/Cairo',
    });
    expect(cairo.status).toBe(201);
    expect(cairo.body.dueAt).toBe(dueAt);
    expect(cairo.body.dueDisplay).toContain('01:59');

    const managed = await instructor.browser.get(`${root}/managed`).expect(200);
    expect(managed.body.syntheticOnly).toBe(true);
    expect(managed.body.manageable).toBe(true);
    expect(managed.body.items.map((row: { id: string }) => row.id)).toEqual(
      expect.arrayContaining([assignment.id, cairo.body.id]),
    );
    expect(managed.body.items[0].extensions).toEqual([]);
    expect(managed.body.offerings).toContainEqual(
      expect.objectContaining({ id: offeringId }),
    );
    expect(managed.body.roster).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          offeringId,
          enrollmentId: studentEnrollmentId,
          userId: student.userId,
        }),
        expect.objectContaining({
          offeringId,
          enrollmentId: otherStudentEnrollmentId,
          userId: otherStudent.userId,
        }),
      ]),
    );

    // The student sees exactly this assignment with their own effective deadline.
    const mine = await student.browser.get(root).expect(200);
    const own = mine.body.items.find(
      (row: { id: string }) => row.id === assignment.id,
    );
    expect(own).toMatchObject({
      id: assignment.id,
      offeringId,
      maxScore: 100,
      dueAt,
      effectiveDueAt: dueAt,
      deadlineSource: 'ASSIGNMENT',
      enrollmentId: studentEnrollmentId,
    });
    expect(own.effectiveDueDisplay).toBe(own.dueDisplay);
    // Nothing about another student, another offering or an address leaks.
    const mineBody = JSON.stringify(mine.body);
    expect(mineBody).not.toContain(otherStudent.email);
    expect(mineBody).not.toContain(instructor.email);
    expect(mineBody).not.toContain(siblingOfferingId);
    for (const row of mine.body.items as Record<string, unknown>[])
      expect(Object.keys(row).sort()).toEqual([
        'courseCode',
        'createdAt',
        'deadlineSource',
        'dueAt',
        'dueDisplay',
        'dueTimeZone',
        'effectiveDueAt',
        'effectiveDueDisplay',
        'eligibilityVersion',
        'enrollmentId',
        'id',
        'instructions',
        'maxScore',
        'offeringId',
        'resultsPublished',
        'resultsPublishedAt',
        'sectionCode',
        'termCode',
        'title',
        'updatedAt',
        'version',
      ]);

    const detail = await student.browser
      .get(`${root}/${assignment.id}`)
      .expect(200);
    expect(detail.body).toMatchObject({
      id: assignment.id,
      effectiveDueAt: dueAt,
      deadlineSource: 'ASSIGNMENT',
    });

    // One student's extension replaces only that student's effective deadline.
    const recorded = await instructor.post(
      `${root}/${assignment.id}/extensions`,
      {
        enrollmentId: studentEnrollmentId,
        newDueAt: laterDueAt,
        reason: 'Documented illness; agreed with the module leader.',
      },
    );
    expect(recorded.status).toBe(201);
    expect(recorded.body).toMatchObject({
      assignmentId: assignment.id,
      enrollmentId: studentEnrollmentId,
      personId: student.personId,
      newDueAt: laterDueAt,
      version: 0,
    });
    expect(recorded.body.newDueDisplay).toContain('00:59');
    expect(recorded.body.assignment.eligibilityVersion).toBe(1);

    const extended = await student.browser
      .get(`${root}/${assignment.id}`)
      .expect(200);
    expect(extended.body).toMatchObject({
      dueAt,
      effectiveDueAt: laterDueAt,
      deadlineSource: 'EXTENSION',
    });
    // The base deadline is untouched: only the effective one moved.
    expect(extended.body.dueAt).toBe(dueAt);

    // The other enrolled student is entirely unaffected.
    const unaffected = await otherStudent.browser
      .get(`${root}/${assignment.id}`)
      .expect(200);
    expect(unaffected.body).toMatchObject({
      effectiveDueAt: dueAt,
      deadlineSource: 'ASSIGNMENT',
    });
    // Nor does a staff reader inherit the student's extension.
    const staffView = await instructor.browser
      .get(`${root}/${assignment.id}`)
      .expect(200);
    expect(staffView.body).toMatchObject({
      effectiveDueAt: dueAt,
      deadlineSource: 'ASSIGNMENT',
    });

    const edited = await instructor.post(
      `${root}/${assignment.id}/extensions/${recorded.body.id}/update`,
      {
        newDueAt: '2027-01-25T23:59:00.000Z',
        reason: 'Corrected to the agreed resubmission date.',
        expectedVersion: 0,
      },
    );
    expect(edited.status).toBe(201);
    expect(edited.body).toMatchObject({
      newDueAt: '2027-01-25T23:59:00.000Z',
      version: 1,
    });
    expect(await eligibilityVersion(admin, assignment.id)).toBe(2);

    // Two extensions never compete for the same student, and a duplicate record
    // for the same enrollment is refused instead of creating a second deadline.
    expect(
      (
        await instructor.post(`${root}/${assignment.id}/extensions`, {
          enrollmentId: studentEnrollmentId,
          newDueAt: '2027-02-01T23:59:00.000Z',
          reason: 'A second, competing deadline for the same student.',
        })
      ).status,
    ).toBe(409);

    const renamed = await instructor.post(`${root}/${assignment.id}/update`, {
      title: 'Synthetic coursework (revised title)',
      expectedVersion: 0,
    });
    expect(renamed.status).toBe(201);
    expect(renamed.body).toMatchObject({
      title: 'Synthetic coursework (revised title)',
      maxScore: 100,
      dueAt,
      version: 1,
    });
    // A title change cannot reinterpret eligibility, so the revision holds.
    expect(renamed.body.eligibilityVersion).toBe(2);

    const rescored = await instructor.post(`${root}/${assignment.id}/update`, {
      maxScore: 50,
      expectedVersion: 1,
    });
    expect(rescored.status).toBe(201);
    expect(rescored.body).toMatchObject({ maxScore: 50, version: 2 });
    expect(rescored.body.eligibilityVersion).toBe(3);

    const extended2 = await instructor.post(`${root}/${assignment.id}/update`, {
      dueAt: '2027-01-20T23:59:00.000Z',
      expectedVersion: 2,
    });
    expect(extended2.status).toBe(201);
    expect(extended2.body.eligibilityVersion).toBe(4);

    const audit = await admin.query(
      'SELECT action,outcome FROM audit_event WHERE target_id = ANY($1::uuid[]) ORDER BY created_at',
      [[assignment.id, recorded.body.id, edited.body.id]],
    );
    expect(audit.rows.map((row: { action: string }) => row.action)).toEqual(
      expect.arrayContaining([
        'assignment.created',
        'assignment.updated',
        'extension.recorded',
        'extension.updated',
      ]),
    );
    expect(
      audit.rows.every((row: { outcome: string }) => row.outcome === 'success'),
    ).toBe(true);
  });

  it('requires MFA, session CSRF, the exact origin and strict bounded input', async () => {
    const created = await create();
    expect(created.status).toBe(201);

    await request(runtime.application.getHttpServer()).get(root).expect(403);
    await instructor.browser
      .post(root)
      .set('origin', origin)
      .send({ offeringId })
      .expect(403);
    await instructor.browser
      .post(root)
      .set('origin', 'http://attacker.invalid')
      .set('x-csrf-token', 'synthetic')
      .send({ offeringId })
      .expect(403);

    for (const body of [
      {
        offeringId,
        title: 'x',
        dueAt,
        dueTimeZone: 'Europe/Berlin',
        maxScore: 10,
        eligibilityVersion: 3,
      },
      {
        offeringId,
        title: '',
        dueAt,
        dueTimeZone: 'Europe/Berlin',
        maxScore: 10,
      },
      {
        offeringId,
        title: 'x',
        dueAt: '2027-01-15 23:59',
        dueTimeZone: 'Europe/Berlin',
        maxScore: 10,
      },
      { offeringId, title: 'x', dueAt, dueTimeZone: '+02:00', maxScore: 10 },
      {
        offeringId,
        title: 'x',
        dueAt,
        dueTimeZone: 'Europe/Berlin',
        maxScore: 12.5,
      },
      {
        offeringId,
        title: 'x',
        dueAt,
        dueTimeZone: 'Europe/Berlin',
        maxScore: 0,
      },
      {
        offeringId,
        title: 'x',
        dueAt,
        dueTimeZone: 'Europe/Berlin',
        maxScore: 10_001,
      },
      {
        offeringId: 'offering',
        title: 'x',
        dueAt,
        dueTimeZone: 'Europe/Berlin',
        maxScore: 10,
      },
      { title: 'x', dueAt, dueTimeZone: 'Europe/Berlin', maxScore: 10 },
    ])
      expect((await instructor.post(root, body)).status).toBe(400);

    for (const body of [
      { expectedVersion: 0 },
      { title: 'x' },
      { title: 'x', expectedVersion: 0, offeringId },
      {
        title: 'x',
        expectedVersion: 0,
        resultsPublishedAt: '2027-02-01T00:00:00.000Z',
      },
      { title: 'x', expectedVersion: -1 },
      { title: 'x', expectedVersion: 0, maxScore: 2.5 },
    ])
      expect(
        (await instructor.post(`${root}/${created.body.id}/update`, body))
          .status,
      ).toBe(400);
    expect(
      (
        await instructor.post(`${root}/not-a-uuid/update`, {
          title: 'x',
          expectedVersion: 0,
        })
      ).status,
    ).toBe(400);

    for (const body of [
      { enrollmentId: studentEnrollmentId, newDueAt: laterDueAt },
      { enrollmentId: studentEnrollmentId, newDueAt: laterDueAt, reason: '' },
      {
        enrollmentId: studentEnrollmentId,
        newDueAt: laterDueAt,
        reason: 'x'.repeat(501),
      },
      {
        enrollmentId: studentEnrollmentId,
        newDueAt: 'next Friday',
        reason: 'x',
      },
      { enrollmentId: 'student', newDueAt: laterDueAt, reason: 'x' },
      {
        enrollmentId: studentEnrollmentId,
        newDueAt: laterDueAt,
        reason: 'x',
        version: 2,
      },
    ])
      expect(
        (await instructor.post(`${root}/${created.body.id}/extensions`, body))
          .status,
      ).toBe(400);

    for (const query of [
      'limit=0',
      'limit=1000',
      'after=cursor',
      'offeringId=nope',
    ])
      await instructor.browser.get(`${root}/managed?${query}`).expect(400);
    await student.browser.get(`${root}?limit=0`).expect(400);
    await student.browser.get(`${root}/not-a-uuid`).expect(400);
  });

  it('denies actors without assignment authority, cross-scope staff and students who try to self-extend', async () => {
    const created = await create();
    expect(created.status).toBe(201);
    const id = created.body.id;

    // An unrelated authenticated account holds no assignment grant at all.
    await outsider.browser.get(`${root}/${id}`).expect(403);
    expect((await create(outsider)).status).toBe(403);
    expect(
      (
        await outsider.post(`${root}/${id}/update`, {
          title: 'Hijacked',
          expectedVersion: 0,
        })
      ).status,
    ).toBe(403);
    // The management listing is an empty view rather than a disclosure, and it
    // says so explicitly instead of the page inferring authority from emptiness.
    const empty = await outsider.browser.get(`${root}/managed`).expect(200);
    expect(empty.body).toMatchObject({
      manageable: false,
      items: [],
      offerings: [],
      roster: [],
    });

    // A student may read their own assignment and may not author anything,
    // including their own extension. Self-extension is not a self-service right.
    await student.browser.get(`${root}/${id}`).expect(200);
    expect((await create(student)).status).toBe(403);
    expect(
      (
        await student.post(`${root}/${id}/update`, {
          dueAt: laterDueAt,
          expectedVersion: 0,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await student.post(`${root}/${id}/extensions`, {
          enrollmentId: studentEnrollmentId,
          newDueAt: laterDueAt,
          reason: 'Self-service extension request.',
        })
      ).status,
    ).toBe(403);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM extension WHERE assignment_id=$1',
        [id],
      ),
    ).toBe(0);
    expect(await eligibilityVersion(admin, id)).toBe(0);
    // Nor may the student widen the maximum score or the deadline by another route.
    expect(
      (
        await student.post(`${root}/${id}/update`, {
          maxScore: 1,
          expectedVersion: 0,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await admin.query(
          'SELECT max_score,due_at FROM assignment WHERE id=$1',
          [id],
        )
      ).rows[0],
    ).toMatchObject({ max_score: 100, due_at: new Date(dueAt) });

    // The instructor of another offering cannot reach this delivery's assignment.
    await siblingInstructor.browser.get(`${root}/${id}`).expect(403);
    expect(
      (
        await siblingInstructor.post(`${root}/${id}/update`, {
          title: 'Cross-offering edit',
          expectedVersion: 0,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await siblingInstructor.post(`${root}/${id}/extensions`, {
          enrollmentId: studentEnrollmentId,
          newDueAt: laterDueAt,
          reason: 'Cross-offering extension.',
        })
      ).status,
    ).toBe(403);
    // Their own management view lists only their own delivery.
    const siblingView = await siblingInstructor.browser
      .get(`${root}/managed`)
      .expect(200);
    expect(siblingView.body.items).toEqual([]);
    expect(siblingView.body.manageable).toBe(true);
    expect(
      siblingView.body.offerings.map((row: { id: string }) => row.id),
    ).toEqual([siblingOfferingId]);

    // A grant whose resource kind is not `assignment` authorizes nothing, even
    // for the exact action and the exact role.
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
      [instructor.userId],
    );
    await seedAssignmentAuthority(admin, {
      userId: instructor.userId,
      role: 'instructor',
      scopeType: 'OFFERING',
      scopeId: offeringId,
      kind: 'catalog',
    });
    expect((await create()).status).toBe(403);
    await admin.query(
      'UPDATE permission_grant SET resource_kind=$1 WHERE assignment_id IN (SELECT id FROM role_assignment WHERE user_id=$2 AND revoked_at IS NULL)',
      ['assignment', instructor.userId],
    );
    expect((await create()).status).toBe(201);
  });

  it('requires a live membership row, so an ended duty is denied immediately', async () => {
    const created = await create();
    expect(created.status).toBe(201);
    await instructor.browser.get(`${root}/managed`).expect(200);

    // The reviewed role assignment and its grants stay exactly as they are; only
    // the teaching duty ends. The very next request must fail.
    await admin.query(
      "UPDATE permission_relationship SET revoked_at=clock_timestamp() WHERE person_id=$1 AND offering_id=$2 AND kind='TEACHING' AND revoked_at IS NULL",
      [instructor.personId, offeringId],
    );
    await instructor.browser.get(`${root}/managed`).expect(200);
    expect((await create()).status).toBe(403);
    expect(
      (
        await instructor.post(`${root}/${created.body.id}/update`, {
          title: 'After the duty ended',
          expectedVersion: 0,
        })
      ).status,
    ).toBe(403);

    // A withdrawn student loses the reading path and the effective deadline with it.
    await admin.query("UPDATE enrollment SET status='WITHDRAWN' WHERE id=$1", [
      studentEnrollmentId,
    ]);
    await student.browser.get(`${root}/${created.body.id}`).expect(403);
    const mine = await student.browser.get(root).expect(200);
    expect(
      mine.body.items.some((row: { id: string }) => row.id === created.body.id),
    ).toBe(false);
  });

  it('rejects wrong-student and wrong-offering extension bindings at the relational boundary', async () => {
    const id = await seedAssignment(admin, {
      offeringId,
      createdBy: instructor.userId,
    });
    const otherAssignment = await seedAssignment(admin, {
      offeringId: siblingOfferingId,
      createdBy: instructor.userId,
    });
    expect(otherAssignment).toBeTruthy();
    const crossEnrollment = (
      await admin.query(
        'SELECT id FROM enrollment WHERE offering_id=$1 AND person_id=$2',
        [siblingOfferingId, student.personId],
      )
    ).rows[0].id as string;

    const insert = (values: unknown[]) =>
      admin.query(
        'INSERT INTO extension(id,assignment_id,enrollment_id,offering_id,person_id,new_due_at,reason,created_by,changed_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)',
        values,
      );
    // An enrollment from a different delivery, with the assignment's own
    // offering, fails the enrollment composite key.
    await expect(
      insert([
        randomUUID(),
        id,
        crossEnrollment,
        offeringId,
        student.personId,
        laterDueAt,
        'Cross-offering enrollment.',
        instructor.userId,
      ]),
    ).rejects.toThrow(/foreign key|violates/);
    // ...and with the enrollment's offering it fails the assignment composite key.
    await expect(
      insert([
        randomUUID(),
        id,
        crossEnrollment,
        siblingOfferingId,
        student.personId,
        laterDueAt,
        'Cross-offering assignment.',
        instructor.userId,
      ]),
    ).rejects.toThrow(/foreign key|violates/);
    // Pairing a real enrollment with somebody else's person is refused too, so a
    // direct SQL writer cannot grant one student's deadline to another.
    await expect(
      insert([
        randomUUID(),
        id,
        studentEnrollmentId,
        offeringId,
        otherStudent.personId,
        laterDueAt,
        'Wrong student.',
        instructor.userId,
      ]),
    ).rejects.toThrow(/foreign key|violates/);
    // The assignment must actually belong to the named offering.
    await expect(
      insert([
        randomUUID(),
        otherAssignment,
        studentEnrollmentId,
        offeringId,
        student.personId,
        laterDueAt,
        'Assignment from another offering.',
        instructor.userId,
      ]),
    ).rejects.toThrow(/foreign key|violates/);

    // The service refuses the same cross-offering enrollment without a 500.
    const response = await instructor.post(`${root}/${id}/extensions`, {
      enrollmentId: crossEnrollment,
      newDueAt: laterDueAt,
      reason: 'Cross-offering enrollment through the API.',
    });
    expect(response.status).toBe(403);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM extension WHERE assignment_id=$1',
        [id],
      ),
    ).toBe(0);

    // History is append-only and identity is immutable.
    const created = await instructor.post(`${root}/${id}/extensions`, {
      enrollmentId: studentEnrollmentId,
      newDueAt: laterDueAt,
      reason: 'Legitimate extension.',
    });
    expect(created.status).toBe(201);
    await expect(
      admin.query('DELETE FROM extension WHERE id=$1', [created.body.id]),
    ).rejects.toThrow('cannot be deleted');
    await expect(
      admin.query('UPDATE extension SET enrollment_id=$1 WHERE id=$2', [
        otherStudentEnrollmentId,
        created.body.id,
      ]),
    ).rejects.toThrow('immutable');
    await expect(
      admin.query('UPDATE extension SET person_id=$1 WHERE id=$2', [
        otherStudent.personId,
        created.body.id,
      ]),
    ).rejects.toThrow(/immutable|foreign key/);
    await expect(
      admin.query('UPDATE assignment SET offering_id=$1 WHERE id=$2', [
        siblingOfferingId,
        id,
      ]),
    ).rejects.toThrow('immutable');
    await expect(
      admin.query('DELETE FROM assignment WHERE id=$1', [id]),
    ).rejects.toThrow('cannot be deleted');
  });

  it('enforces the extension window against the exact assignment deadline', async () => {
    const created = await create();
    const id = created.body.id;

    const attempt = (newDueAt: string) =>
      instructor.post(`${root}/${id}/extensions`, {
        enrollmentId: studentEnrollmentId,
        newDueAt,
        reason: 'Synthetic window probe.',
      });

    // Before, at and far beyond the reviewed window are all refused.
    expect((await attempt('2027-01-10T23:59:00.000Z')).status).toBe(400);
    expect((await attempt(dueAt)).status).toBe(400);
    expect((await attempt('2028-02-01T00:00:00.000Z')).status).toBe(400);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM extension WHERE assignment_id=$1',
        [id],
      ),
    ).toBe(0);

    // One second past the deadline is inside the rule.
    const accepted = await attempt('2027-01-15T23:59:01.000Z');
    expect(accepted.status).toBe(201);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM extension WHERE assignment_id=$1',
        [id],
      ),
    ).toBe(1);
    // The reviewed bound is inclusive at due_at + 366 days, and refused one
    // second beyond it.
    const thirdEnrollment = await enroll(thirdStudent, offeringId);
    const atBound = await instructor.post(`${root}/${id}/extensions`, {
      enrollmentId: thirdEnrollment,
      newDueAt: '2028-01-16T23:59:00.000Z',
      reason: 'Exactly at the reviewed one-year bound.',
    });
    expect(atBound.status).toBe(201);
    expect(
      (
        await instructor.post(
          `${root}/${id}/extensions/${atBound.body.id}/update`,
          {
            newDueAt: '2028-01-16T23:59:01.000Z',
            reason: 'One second beyond the reviewed one-year bound.',
            expectedVersion: 0,
          },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await admin.query('SELECT new_due_at FROM extension WHERE id=$1', [
          atBound.body.id,
        ])
      ).rows[0].new_due_at,
    ).toEqual(new Date('2028-01-16T23:59:00.000Z'));

    // An extension can be shortened back toward (but never below) the base deadline.
    const shortened = await instructor.post(
      `${root}/${id}/extensions/${accepted.body.id}/update`,
      {
        newDueAt: '2027-01-16T23:59:00.000Z',
        reason: 'Shortened after review.',
        expectedVersion: 0,
      },
    );
    expect(shortened.status).toBe(201);
    expect(
      (
        await instructor.post(
          `${root}/${id}/extensions/${accepted.body.id}/update`,
          {
            newDueAt: '2027-01-10T23:59:00.000Z',
            reason: 'Below the base deadline.',
            expectedVersion: 1,
          },
        )
      ).status,
    ).toBe(400);

    // A withdrawn enrollment cannot receive or keep an extension.
    const withdrawn = await enroll(
      otherStudent,
      siblingOfferingId,
      'WITHDRAWN',
    );
    expect(
      (
        await instructor.post(`${root}/${id}/extensions`, {
          enrollmentId: withdrawn,
          newDueAt: laterDueAt,
          reason: 'Withdrawn enrollment.',
        })
      ).status,
    ).toBe(403);
    await expect(
      admin.query(
        'INSERT INTO extension(id,assignment_id,enrollment_id,offering_id,person_id,new_due_at,reason,created_by,changed_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)',
        [
          randomUUID(),
          id,
          studentEnrollmentId,
          offeringId,
          student.personId,
          laterDueAt,
          'Duplicate for the same enrollment.',
          instructor.userId,
        ],
      ),
    ).rejects.toThrow(/duplicate key/);
  });

  it('allows exactly one of two concurrent extension records and of two concurrent edits', async () => {
    const created = await create();
    const id = created.body.id;

    const recorded = await Promise.all([
      instructor.post(`${root}/${id}/extensions`, {
        enrollmentId: studentEnrollmentId,
        newDueAt: laterDueAt,
        reason: 'Concurrent extension, first attempt.',
      }),
      instructor.post(`${root}/${id}/extensions`, {
        enrollmentId: studentEnrollmentId,
        newDueAt: laterDueAt,
        reason: 'Concurrent extension, second attempt.',
      }),
    ]);
    expect(recorded.map((response) => response.status).sort()).toEqual([
      201, 409,
    ]);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM extension WHERE assignment_id=$1',
        [id],
      ),
    ).toBe(1);
    expect(
      await count(
        "SELECT count(*)::int AS count FROM audit_event WHERE action='extension.recorded' AND outcome='success' AND target_id IN (SELECT id FROM extension WHERE assignment_id=$1)",
        [id],
      ),
    ).toBe(1);

    const winner = recorded.find((response) => response.status === 201)!;
    const edits = await Promise.all([
      instructor.post(`${root}/${id}/extensions/${winner.body.id}/update`, {
        newDueAt: '2027-01-24T23:59:00.000Z',
        reason: 'Concurrent edit, first writer.',
        expectedVersion: 0,
      }),
      instructor.post(`${root}/${id}/extensions/${winner.body.id}/update`, {
        newDueAt: '2027-01-26T23:59:00.000Z',
        reason: 'Concurrent edit, second writer.',
        expectedVersion: 0,
      }),
    ]);
    expect(edits.map((response) => response.status).sort()).toEqual([201, 409]);
    // Exactly one value won; the loser did not silently overwrite it.
    const stored = (
      await admin.query(
        'SELECT new_due_at,version FROM extension WHERE id=$1',
        [winner.body.id],
      )
    ).rows[0];
    expect(stored.version).toBe(1);
    const accepted = edits.find((response) => response.status === 201)!;
    expect(stored.new_due_at).toEqual(new Date(accepted.body.newDueAt));
    expect(
      await count(
        "SELECT count(*)::int AS count FROM audit_event WHERE action='extension.updated' AND outcome='success' AND target_id=$1",
        [winner.body.id],
      ),
    ).toBe(1);

    // A stale expected version is refused rather than reinterpreted.
    expect(
      (
        await instructor.post(
          `${root}/${id}/extensions/${winner.body.id}/update`,
          {
            newDueAt: '2027-01-28T23:59:00.000Z',
            reason: 'Stale version.',
            expectedVersion: 0,
          },
        )
      ).status,
    ).toBe(409);
  });

  it('freezes the maximum and the ordinary deadline once a result is published', async () => {
    const created = await create();
    const id = created.body.id;
    const recorded = await instructor.post(`${root}/${id}/extensions`, {
      enrollmentId: studentEnrollmentId,
      newDueAt: laterDueAt,
      reason: 'Pre-publication extension.',
    });
    expect(recorded.status).toBe(201);
    const beforePublication = await instructor.browser
      .get(`${root}/${id}`)
      .expect(200);
    expect(beforePublication.body.resultsPublished).toBe(false);

    // #19 will set this marker under the same assignment row lock.
    await markPublished(admin, id);
    const published = await instructor.browser.get(`${root}/${id}`).expect(200);
    expect(published.body).toMatchObject({
      resultsPublished: true,
      maxScore: 100,
    });
    expect(published.body.resultsPublishedAt).toEqual(expect.any(String));
    const version = published.body.version as number;

    // Ordinary maximum-score and deadline changes are refused with a conflict,
    // not a silent rewrite of a published result.
    expect(
      (
        await instructor.post(`${root}/${id}/update`, {
          maxScore: 50,
          expectedVersion: version,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await instructor.post(`${root}/${id}/update`, {
          dueAt: '2027-02-01T23:59:00.000Z',
          expectedVersion: version,
        })
      ).status,
    ).toBe(409);
    // Extensions move the deadline, so they are refused after publication too.
    expect(
      (
        await instructor.post(`${root}/${id}/extensions`, {
          enrollmentId: otherStudentEnrollmentId,
          newDueAt: '2027-02-01T23:59:00.000Z',
          reason: 'Post-publication extension.',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await instructor.post(
          `${root}/${id}/extensions/${recorded.body.id}/update`,
          {
            newDueAt: '2027-02-01T23:59:00.000Z',
            reason: 'Post-publication extension edit.',
            expectedVersion: 0,
          },
        )
      ).status,
    ).toBe(409);
    // Presentation-only edits remain available.
    const renamed = await instructor.post(`${root}/${id}/update`, {
      title: 'Synthetic coursework (clarified)',
      expectedVersion: version,
    });
    expect(renamed.status).toBe(201);
    expect(renamed.body).toMatchObject({
      title: 'Synthetic coursework (clarified)',
      maxScore: 100,
      dueAt,
      resultsPublishedAt: published.body.resultsPublishedAt,
    });
    expect(renamed.body.eligibilityVersion).toBe(
      published.body.eligibilityVersion,
    );

    // The database refuses the same rewrites independently of the service.
    await expect(
      admin.query('UPDATE assignment SET max_score=50 WHERE id=$1', [id]),
    ).rejects.toThrow(/frozen after the first publication/);
    await expect(
      admin.query(
        "UPDATE assignment SET due_at=due_at + interval '1 day' WHERE id=$1",
        [id],
      ),
    ).rejects.toThrow(/cannot be reinterpreted/);
    // The marker is append-only: it cannot be cleared to unfreeze the row.
    await expect(
      admin.query(
        'UPDATE assignment SET results_published_at=NULL WHERE id=$1',
        [id],
      ),
    ).rejects.toThrow(/immutable/);
    // Eligibility revisions never move backwards, whatever the writer.
    await expect(
      admin.query('UPDATE assignment SET eligibility_version=0 WHERE id=$1', [
        id,
      ]),
    ).rejects.toThrow(/cannot move backwards/);
    // History is never deleted.
    await expect(
      admin.query('DELETE FROM assignment WHERE id=$1', [id]),
    ).rejects.toThrow('cannot be deleted');

    // Publication and a denominator change in the *same* statement are refused:
    // the freeze is evaluated against the marker the statement is setting.
    const unpublished = await create(instructor, {
      title: 'Synthetic never-published coursework',
    });
    expect(unpublished.status).toBe(201);
    await expect(
      admin.query(
        'UPDATE assignment SET results_published_at=clock_timestamp(), max_score=50 WHERE id=$1',
        [unpublished.body.id],
      ),
    ).rejects.toThrow(/frozen after the first publication/);
    // A clean publication of an unchanged row is still allowed, and it advances
    // the shared revision exactly once.
    await markPublished(admin, unpublished.body.id);
    const afterPublish = await instructor.browser
      .get(`${root}/${unpublished.body.id}`)
      .expect(200);
    expect(afterPublish.body).toMatchObject({
      resultsPublished: true,
      eligibilityVersion: unpublished.body.eligibilityVersion + 1,
    });
  });

  it('rolls the whole mutation back when its mandatory audit write fails', async () => {
    await admin.query(
      "CREATE FUNCTION assignment_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action IN ('assignment.created','extension.recorded') THEN RAISE EXCEPTION 'synthetic assignment audit failure'; END IF; RETURN NEW; END $$",
    );
    await admin.query(
      'CREATE TRIGGER assignment_test_failure BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION assignment_test_failure()',
    );
    let assignmentId: string;
    try {
      expect((await create()).status).toBe(500);
      expect(
        await count(
          'SELECT count(*)::int AS count FROM assignment WHERE offering_id=$1',
          [offeringId],
        ),
      ).toBe(0);

      // Create one outside the failure window so the extension path can be probed.
      await admin.query('DROP TRIGGER assignment_test_failure ON audit_event');
      const created = await create();
      expect(created.status).toBe(201);
      assignmentId = created.body.id;
      await admin.query(
        'CREATE TRIGGER assignment_test_failure BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION assignment_test_failure()',
      );

      expect(
        (
          await instructor.post(`${root}/${assignmentId}/extensions`, {
            enrollmentId: studentEnrollmentId,
            newDueAt: laterDueAt,
            reason: 'Audit failure must roll this back.',
          })
        ).status,
      ).toBe(500);
    } finally {
      await admin.query(
        'DROP TRIGGER IF EXISTS assignment_test_failure ON audit_event',
      );
      await admin.query('DROP FUNCTION IF EXISTS assignment_test_failure()');
    }
    // No extension and no eligibility advance survived the failed audit.
    expect(
      await count(
        'SELECT count(*)::int AS count FROM extension WHERE assignment_id=$1',
        [assignmentId!],
      ),
    ).toBe(0);
    expect(await eligibilityVersion(admin, assignmentId!)).toBe(0);
    expect(
      (await instructor.browser.get(`${root}/${assignmentId!}`).expect(200))
        .body,
    ).toMatchObject({ maxScore: 100, eligibilityVersion: 0 });
  });

  it('keeps archived and closed offerings read-only for assignment state', async () => {
    const draft = await seedOffering(admin, {
      courseId: await seedCourse(admin, {
        departmentId: department,
        code: `CRS-${short()}`,
      }),
      termId: term,
      orgUnitId: department,
      sectionCode: 'D',
      status: 'DRAFT',
    });
    await staff(instructor, draft);
    // Planning a draft delivery is ordinary work.
    const planned = await create(instructor, { offeringId: draft });
    expect(planned.status).toBe(201);

    const closed = await offering(department, 'C');
    await staff(instructor, closed);
    const created = await create(instructor, { offeringId: closed });
    expect(created.status).toBe(201);
    const recorded = await instructor.post(
      `${root}/${created.body.id}/extensions`,
      {
        enrollmentId: await enroll(otherStudent, closed),
        newDueAt: laterDueAt,
        reason: 'Extension while the delivery is open.',
      },
    );
    expect(recorded.status).toBe(201);

    await admin.query("UPDATE offering SET status='CLOSED' WHERE id=$1", [
      closed,
    ]);
    expect(
      (
        await instructor.post(`${root}/${created.body.id}/update`, {
          title: 'Post-close edit',
          expectedVersion: 0,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await instructor.post(`${root}/${created.body.id}/extensions`, {
          enrollmentId: studentEnrollmentId,
          newDueAt: '2027-01-30T23:59:00.000Z',
          reason: 'Post-close extension.',
        })
      ).status,
    ).toBe(409);

    await admin.query("UPDATE offering SET status='ARCHIVED' WHERE id=$1", [
      closed,
    ]);
    // An archived delivery is a closed historical record: no new assignment, no
    // edit, no extension, and only an approved amendment could ever reach it.
    expect((await create(instructor, { offeringId: closed })).status).toBe(409);
    expect(
      (
        await instructor.post(`${root}/${created.body.id}/update`, {
          title: 'Archived edit',
          expectedVersion: 0,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await instructor.post(`${root}/${created.body.id}/extensions`, {
          enrollmentId: studentEnrollmentId,
          newDueAt: '2027-01-30T23:59:00.000Z',
          reason: 'Archived extension.',
        })
      ).status,
    ).toBe(409);
    // And it disappears from both listings once archived.
    const managed = await instructor.browser.get(`${root}/managed`).expect(200);
    expect(
      managed.body.items.some(
        (row: { id: string }) => row.id === created.body.id,
      ),
    ).toBe(false);
    await student.browser.get(`${root}/${planned.body.id}`).expect(403);
  });
});
