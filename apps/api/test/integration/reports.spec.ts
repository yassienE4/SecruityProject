import 'reflect-metadata';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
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
  seedAssignment,
  seedEnrollment,
  seedTeachingDuty,
} from '../helpers/assignments';
import { seedPrivateFileGrant } from '../helpers/private-files';
import { privilegePermissionKind } from '../../src/privilege-policy';
import { resetAttemptLedger } from '../helpers/attempts';
import {
  resetSubmissions,
  seedAttempt,
  seedReceipt,
} from '../helpers/submissions';
import { resetGrades } from '../helpers/grades';
import { resetAmendments, seedAmendment } from '../helpers/amendments';
import {
  approveConfirmedDraft,
  seedPublication,
} from '../helpers/publications';
import {
  reportExportBodyRows,
  reportExportRows,
  resetReports,
} from '../helpers/reports';

const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';
const pastDue = new Date('2026-10-01T23:59:00.000Z');
const timelyReceipt = new Date('2026-09-20T10:00:00.000Z');

type CoarseCell = { suppressed: boolean; value: number | null };

type Catalogue = {
  syntheticOnly: boolean;
  requirement: string;
  threshold: number;
  manageable: boolean;
  canAggregate: boolean;
  canIdentify: boolean;
  canExport: boolean;
  assignments: {
    id: string;
    offeringId: string;
    courseCode: string;
    sectionCode: string;
    termCode: string;
    title: string;
    dueAt: string;
    maxScore: number;
    resultsPublished: boolean;
  }[];
  next: string | null;
};

type Aggregate = {
  syntheticOnly: boolean;
  requirement: string;
  threshold: number;
  assignment: { id: string; offeringId: string; title: string };
  counts: {
    enrolled: CoarseCell;
    published: CoarseCell;
    pending: CoarseCell;
    amended: CoarseCell;
  };
  meanScore: { suppressed: boolean; value: number | null };
  notice: string;
};

type RosterItem = {
  personId: string;
  displayName: string;
  publishedRevision: number | null;
  score: number | null;
  maximumScore: number | null;
  publishedAt: string | null;
  amended: boolean;
  revisionCount: number;
};

type Roster = {
  syntheticOnly: boolean;
  requirement: string;
  assignment: { id: string };
  items: RosterItem[];
  columns: string[];
  next: string | null;
  truncated: boolean;
  notice: string;
};

type ExportCreated = {
  syntheticOnly: boolean;
  requirement: string;
  export: {
    id: string;
    view: string;
    assignmentId: string;
    rowCount: number;
    createdAt: string;
    expiresAt: string;
    downloadPath: string;
  };
};

/**
 * Scoped reports and oversight through HTTP, real PostgreSQL and the real SQL
 * guards.
 *
 * The promise this slice makes is narrow and each test below is one half of it:
 * every report is a named, separately-reviewed action; an aggregate is not an
 * identifiable read and neither is an export; small cohorts are withheld rather
 * than rounded; an export is authorized when it is generated *and* again when it
 * is downloaded, so revocation closes the very next request while the record
 * survives as history; and the oversight record says who asked for what and how
 * many rows, without becoming a second copy of the report.
 */
describe('scoped reports and oversight through HTTP and real PostgreSQL', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let runtimePool: Pool;
  let manager: Actor;
  let instructor: Actor;
  let coordinator: Actor;
  let siblingInstructor: Actor;
  let linkedInstructor: Actor;
  let support: Actor;
  let platform: Actor;
  let student: Actor;
  let otherStudent: Actor;
  let university: string;
  let department: string;
  let otherDepartment: string;
  let term: string;
  let offeringId: string;
  let siblingOfferingId: string;
  let foreignOfferingId: string;
  let assignmentId: string;
  let siblingAssignmentId: string;
  let foreignAssignmentId: string;
  let enrollmentId: string;
  let otherEnrollmentId: string;
  let attemptId: string;
  let otherAttemptId: string;

  type Actor = Awaited<ReturnType<typeof actor>>;

  beforeAll(async () => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable database required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    runtimePool = new Pool({ connectionString: environment.DATABASE_URL });
    runtime = await createApplication();
    await resetAttemptLedger(admin);
    manager = await actor('Synthetic report manager');
    instructor = await actor('Synthetic report instructor');
    coordinator = await actor('Synthetic report coordinator');
    siblingInstructor = await actor('Synthetic sibling report instructor');
    linkedInstructor = await actor('Synthetic linked report instructor');
    support = await actor('Synthetic report support officer');
    platform = await actor('Synthetic report platform administrator');
    student = await actor('Synthetic reported student');
    otherStudent = await actor('Synthetic second reported student');

    const existing = await admin.query(
      "SELECT id FROM org_unit WHERE kind='UNIVERSITY'",
    );
    university =
      existing.rows[0]?.id ??
      (await seedOrgUnit(admin, {
        kind: 'UNIVERSITY',
        code: 'RPT-UNI',
        name: 'Synthetic University',
      }));
    [department, otherDepartment] = await twoDepartments();
    term = await seedAcademicTerm(admin, {
      code: `T-RPT-${short()}`,
      startsAt: new Date(Date.UTC(2026, 8, 5, 8, 0, 0)),
      endsAt: new Date(Date.UTC(2027, 5, 20, 18, 0, 0)),
    });
  }, 240000);

  beforeEach(async () => {
    await resetAttemptLedger(admin);
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
    );
    await admin.query(
      'UPDATE permission_relationship SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
    );
    await resetReports(admin);
    await resetSubmissions(admin);
    await resetGrades(admin);
    await resetAmendments(admin);

    offeringId = await offering(department, 'A');
    siblingOfferingId = await offering(department, 'B');
    foreignOfferingId = await offering(otherDepartment, 'A');
    assignmentId = await seedAssignment(admin, {
      offeringId,
      createdBy: instructor.userId,
      dueAt: pastDue,
      maxScore: 100,
    });
    siblingAssignmentId = await seedAssignment(admin, {
      offeringId: siblingOfferingId,
      createdBy: siblingInstructor.userId,
      dueAt: pastDue,
      maxScore: 100,
    });
    foreignAssignmentId = await seedAssignment(admin, {
      offeringId: foreignOfferingId,
      createdBy: instructor.userId,
      dueAt: pastDue,
      maxScore: 100,
    });

    enrollmentId = await enroll(student, offeringId);
    otherEnrollmentId = await enroll(otherStudent, offeringId);
    attemptId = await cleanAttempt(student, enrollmentId, assignmentId);
    otherAttemptId = await cleanAttempt(
      otherStudent,
      otherEnrollmentId,
      assignmentId,
    );

    // An academic manager: delegated oversight, no teaching duty required. This
    // is the role the catalog makes eligible for the counted view.
    await staff(manager, offeringId, 'academic_manager', [
      'report.aggregate',
      'report.identifiable',
      'report.export',
    ]);
    // A teacher reports on the delivery they actually teach.
    await staff(instructor, offeringId, 'instructor', [
      'grade.draft',
      'grade.read',
      'grade.publish',
      'report.identifiable',
      'report.export',
    ]);
    await staff(coordinator, offeringId, 'course_coordinator', [
      'report.identifiable',
      'report.export',
    ]);
    // A teacher in a different delivery: genuinely holds the actions elsewhere.
    await staff(siblingInstructor, siblingOfferingId, 'instructor', [
      'grade.draft',
      'grade.read',
      'grade.publish',
      'report.identifiable',
      'report.export',
    ]);
    // A teacher who is also a student of this delivery: the conflict term must
    // stop an oversight grant being used to read their own cohort.
    await staff(linkedInstructor, offeringId, 'instructor', [
      'report.identifiable',
      'report.export',
    ]);
    await enroll(linkedInstructor, offeringId);
    // Support and platform roles are given *planted* report grants. The reviewed
    // catalog makes neither role eligible, so the grants are inert.
    for (const planted of [support, platform]) {
      const role =
        planted === support ? 'student_support' : 'platform_administrator';
      for (const action of [
        'report.aggregate',
        'report.identifiable',
        'report.export',
      ])
        await seedPrivateFileGrant(admin, {
          userId: planted.userId,
          role,
          action,
          resourceKind: privilegePermissionKind(action),
          offeringId,
          organizationId: university,
        });
    }
    void foreignOfferingId;
    void foreignAssignmentId;
    void attemptId;
    void otherAttemptId;
  }, 240000);

  afterAll(async () => {
    await admin?.query('DELETE FROM identity_attempt');
    await runtime?.close();
    await runtimePool?.end();
    await admin?.end();
  });

  function short() {
    return randomUUID().slice(0, 8).toUpperCase();
  }

  async function twoDepartments() {
    const found = (
      await admin.query(
        `SELECT department.id, department.parent_id AS "parentId"
         FROM org_unit department WHERE department.kind='DEPARTMENT'
         ORDER BY department.id LIMIT 50`,
      )
    ).rows as { id: string; parentId: string | null }[];
    const distinct: { id: string; parentId: string | null }[] = [];
    for (const row of found) {
      if (!distinct.some((entry) => entry.parentId === row.parentId))
        distinct.push(row);
      if (distinct.length === 2) break;
    }
    while (distinct.length < 2) {
      const faculty =
        (
          await admin.query(
            "SELECT id FROM org_unit WHERE kind='FACULTY' ORDER BY id LIMIT 1",
          )
        ).rows[0]?.id ??
        (await seedOrgUnit(admin, {
          kind: 'FACULTY',
          parentId: university,
          code: `FAC-RPT-${short()}`,
          name: 'Synthetic Faculty of Reporting',
        }));
      distinct.push({
        id: await seedOrgUnit(admin, {
          kind: 'DEPARTMENT',
          parentId: faculty,
          code: `DEP-RPT-${short()}`,
          name: 'Synthetic Department of Reporting',
        }),
        parentId: faculty,
      });
    }
    return [distinct[0]!.id, distinct[1]!.id] as const;
  }

  async function offering(departmentId: string, section: string) {
    return seedOffering(admin, {
      courseId: await seedCourse(admin, {
        departmentId,
        code: `RPT-${short()}`,
      }),
      termId: term,
      orgUnitId: departmentId,
      sectionCode: section,
      status: 'OPEN',
    });
  }

  async function staff(
    acting: Actor,
    offering: string,
    role:
      | 'instructor'
      | 'teaching_assistant'
      | 'course_coordinator'
      | 'academic_manager',
    actions: readonly string[],
  ) {
    // A manager holds oversight through the delegated scope itself, exactly as
    // `reportingPredicate` reads it; a teacher needs a live duty in the delivery.
    if (role !== 'academic_manager')
      await seedTeachingDuty(admin, {
        userId: acting.userId,
        personId: acting.personId,
        offeringId: offering,
        duty:
          role === 'course_coordinator'
            ? 'COORDINATOR'
            : role === 'teaching_assistant'
              ? 'TEACHING_ASSISTANT'
              : 'INSTRUCTOR',
        changedBy: instructor.userId,
      });
    for (const action of actions)
      await seedPrivateFileGrant(admin, {
        userId: acting.userId,
        role,
        action,
        // The fixture never mints a grant shape the runtime would not read: the
        // resource kind comes from the one function the privilege catalog uses.
        resourceKind: privilegePermissionKind(action),
        offeringId: offering,
        organizationId: university,
      });
  }

  async function enroll(acting: Actor, offering: string) {
    const id = await seedEnrollment(admin, {
      userId: acting.userId,
      personId: acting.personId,
      offeringId: offering,
      changedBy: instructor.userId,
    });
    for (const action of ['attempt.upload', 'attempt.read', 'assignment.read'])
      await seedPrivateFileGrant(admin, {
        userId: acting.userId,
        role: 'student',
        action,
        resourceKind: privilegePermissionKind(action),
        offeringId: offering,
        organizationId: university,
      });
    await seedPrivateFileGrant(admin, {
      userId: acting.userId,
      role: 'student',
      action: 'grade.read',
      resourceKind: privilegePermissionKind('grade.read'),
      offeringId: offering,
      organizationId: university,
    });
    return id;
  }

  async function cleanAttempt(
    acting: Actor,
    enrollment: string,
    assignment: string,
    offering = offeringId,
  ) {
    const file = await seedReceipt(admin, {
      offeringId: offering,
      ownerPersonId: acting.personId,
      state: 'CLEAN',
      receivedAt: timelyReceipt,
    });
    return seedAttempt(admin, {
      assignmentId: assignment,
      enrollmentId: enrollment,
      offeringId: offering,
      personId: acting.personId,
      privateFileId: file,
      createdBy: acting.userId,
    });
  }

  async function actor(displayName: string) {
    const browser = request.agent(runtime.application.getHttpServer());
    async function post(path: string, body: object) {
      const csrf = (await browser.get('/api/auth/csrf')).body.csrfToken;
      return browser
        .post(path)
        .set('origin', origin)
        .set('x-csrf-token', csrf)
        .send(body);
    }
    const personId = randomUUID();
    const userId = randomUUID();
    const email = `report-${userId}@example.invalid`;
    const token = randomBytes(32).toString('base64url');
    await admin.query(
      'INSERT INTO person (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
      [personId, displayName],
    );
    await admin.query(
      'INSERT INTO user_account (id, person_id, email_canonical) VALUES ($1,$2,$3)',
      [userId, personId, email],
    );
    await admin.query(
      "INSERT INTO action_token (id,user_id,purpose,token_hash,expires_at) VALUES ($1,$2,'INVITATION',$3,now()+interval '10 minutes')",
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

  /**
   * Publish one student's first result through the real #19 routes, because a
   * report must read genuine published history rather than a fixture the report
   * itself could shape.
   */
  async function publishFirstResult(
    options: {
      person?: Actor;
      enrollment?: string;
      attempt?: string;
      score?: number;
    } = {},
  ) {
    const person = options.person ?? student;
    const enrollment = options.enrollment ?? enrollmentId;
    const attempt = options.attempt ?? attemptId;
    const marking = await instructor.browser.get(
      `/api/grades/assignments?assignmentId=${assignmentId}`,
    );
    expect(marking.status).toBe(200);
    const item = marking.body.items.find(
      (entry: { id: string }) => entry.id === assignmentId,
    );
    const created = await instructor.post('/api/grades/drafts', {
      assignmentId,
      enrollmentId: enrollment,
      attemptId: attempt,
      score: options.score ?? 72,
      feedback: 'Clear method; limitations are thin.',
      expectedEligibilityVersion: item.eligibilityVersion,
      expectedMaximumScore: item.maxScore,
    });
    expect(created.status).toBe(201);
    const afterCreate = (
      await instructor.browser.get(
        `/api/grades/assignments?assignmentId=${assignmentId}`,
      )
    ).body.items.find((entry: { id: string }) => entry.id === assignmentId);
    const row = afterCreate.students.find(
      (entry: { personId: string }) => entry.personId === person.personId,
    );
    const confirmed = await instructor.post(
      `/api/grades/drafts/${created.body.id}/confirm`,
      {
        expectedEligibilityVersion: afterCreate.eligibilityVersion,
        expectedMaximumScore: afterCreate.maxScore,
        expectedVersion: row.draft.version,
      },
    );
    expect(confirmed.status).toBe(201);
    await approveConfirmedDraft(admin, { draftId: created.body.id });
    const afterConfirm = (
      await instructor.browser.get(
        `/api/grades/assignments?assignmentId=${assignmentId}`,
      )
    ).body.items.find((entry: { id: string }) => entry.id === assignmentId);
    const confirmedRow = afterConfirm.students.find(
      (entry: { personId: string }) => entry.personId === person.personId,
    );
    const published = await instructor.post(
      `/api/grades/drafts/${created.body.id}/publish`,
      {
        expectedEligibilityVersion: afterConfirm.eligibilityVersion,
        expectedMaximumScore: afterConfirm.maxScore,
        expectedVersion: confirmedRow.draft.version,
      },
    );
    expect(published.status).toBe(201);
    return published.body.publication as { revision: number; score: number };
  }

  function catalogue(acting: Actor, query = '') {
    return acting.browser.get(`/api/reports${query}`);
  }

  function aggregate(acting: Actor, assignment = assignmentId, query = '') {
    return acting.browser.get(`/api/reports/aggregate/${assignment}${query}`);
  }

  function assessment(acting: Actor, assignment = assignmentId, query = '') {
    return acting.browser.get(
      `/api/reports/assessment?assignmentId=${assignment}${query}`,
    );
  }

  function createExport(
    acting: Actor,
    body: Record<string, unknown> = {
      view: 'ASSESSMENT_ROSTER',
      assignmentId,
    },
  ) {
    return acting.post('/api/reports/exports', body);
  }

  function download(acting: Actor, exportId: string) {
    return acting.browser.get(`/api/reports/exports/${exportId}/download`);
  }

  async function exportIdOf(acting: Actor, body?: Record<string, unknown>) {
    const created = await createExport(acting, body);
    expect(created.status).toBe(201);
    return (created.body as ExportCreated).export.id;
  }

  /**
   * A refusal is a status, never a reason code. `SafeErrorFilter` answers with
   * `request-rejected` alone, so a caller cannot mine an error envelope for
   * scope, existence or policy state. Asserting the empty envelope is part of the
   * contract.
   */
  async function expectOpaqueDenial(response: {
    status: number;
    body: unknown;
  }) {
    expect(response.status).toBe(403);
    expect(response.body).toEqual({ status: 'request-rejected' });
  }

  it('gives each approved view its own action, and refuses the counted view to an identifiable-only reader', async () => {
    await publishFirstResult();

    // The manager holds all three and sees all three offered.
    const managerView = await catalogue(manager);
    expect(managerView.status).toBe(200);
    expect(managerView.body as Catalogue).toMatchObject({
      syntheticOnly: true,
      threshold: 5,
      manageable: true,
      canAggregate: true,
      canIdentify: true,
      canExport: true,
    });
    expect((managerView.body as Catalogue).assignments[0]!.id).toBe(
      assignmentId,
    );

    // The instructor holds the identifiable and export actions but *not* the
    // counted one, and the catalog is honest about it...
    const instructorView = await catalogue(instructor);
    expect(instructorView.status).toBe(200);
    expect(instructorView.body as Catalogue).toMatchObject({
      canAggregate: false,
      canIdentify: true,
      canExport: true,
    });
    // ...and the counted route is refused, not shown as an empty aggregate.
    await expectOpaqueDenial(await aggregate(instructor));

    // The counted view genuinely works for the manager.
    const counted = await aggregate(manager);
    expect(counted.status).toBe(200);
    expect((counted.body as Aggregate).assignment.id).toBe(assignmentId);

    // An identifiable-only reader cannot export either: export is its own action.
    await admin.query(
      `UPDATE permission_grant SET revoked_at=clock_timestamp()
        WHERE action='report.export'
        AND assignment_id IN (
          SELECT id FROM role_assignment WHERE user_id=$1 AND revoked_at IS NULL
        )`,
      [coordinator.userId],
    );
    const reduced = await catalogue(coordinator);
    expect((reduced.body as Catalogue).canExport).toBe(false);
    await expectOpaqueDenial(await createExport(coordinator));

    // Every refusal above was audited as a denial, without a filter or a name.
    const denials = await admin.query(
      `SELECT action, outcome FROM audit_event
        WHERE action='report.denied' AND outcome='denied'`,
    );
    expect(denials.rows.length).toBeGreaterThanOrEqual(2);
  }, 240000);

  it('keeps each scope closed in both directions and never turns a report into an existence oracle', async () => {
    await publishFirstResult();

    // A teacher of the *sibling* delivery holds the actions there, and is refused
    // here — in both directions.
    expect(
      (await assessment(siblingInstructor, siblingAssignmentId)).status,
    ).toBe(200);
    await expectOpaqueDenial(await assessment(instructor, siblingAssignmentId));
    await expectOpaqueDenial(await assessment(siblingInstructor));

    // An assignment in another department is denied to both, even though the
    // teacher's grant is university-wide in the fixture.
    await expectOpaqueDenial(await assessment(instructor, foreignAssignmentId));

    // An identifier that exists nowhere is the same answer as a foreign one.
    const unknown = await assessment(instructor, randomUUID());
    await expectOpaqueDenial(unknown);
    const foreign = await assessment(instructor, siblingAssignmentId);
    await expectOpaqueDenial(foreign);
    expect(unknown.body).toEqual(foreign.body);

    // The catalogue lists only what the caller may reach: no sibling, no foreign.
    const listed = (await catalogue(instructor)).body as Catalogue;
    expect(listed.assignments.map((entry) => entry.id)).toEqual([assignmentId]);

    // A person enrolled in the delivery is conflicted out of overseeing it, even
    // holding a real identifiable+export grant.
    await expectOpaqueDenial(await assessment(linkedInstructor));
    await expectOpaqueDenial(await createExport(linkedInstructor));

    // A filter is not a widening: an unknown query field is refused outright.
    await instructor.browser
      .get(
        `/api/reports/assessment?assignmentId=${assignmentId}&personId=${student.personId}`,
      )
      .expect(400);
    await instructor.browser
      .get(
        `/api/reports/assessment?assignmentId=${assignmentId}&offeringId=${offeringId}`,
      )
      .expect(400);
    await instructor.browser
      .get(`/api/reports/aggregate/${assignmentId}?limit=2`)
      .expect(400);
  }, 240000);

  it('keeps a planted report grant inert on support and platform roles', async () => {
    await publishFirstResult();

    // The grants exist and are live: this is not a missing-row test.
    const planted = await admin.query(
      `SELECT count(*)::int AS total FROM permission_grant
        WHERE action LIKE 'report.%' AND revoked_at IS NULL
        AND assignment_id IN (
          SELECT assignment.id FROM role_assignment assignment
          JOIN role ON role.id = assignment.role_id
          WHERE role.code IN ('student_support','platform_administrator')
          AND assignment.revoked_at IS NULL)`,
    );
    expect(planted.rows[0].total).toBeGreaterThanOrEqual(6);

    for (const acting of [support, platform]) {
      await expectOpaqueDenial(await catalogue(acting));
      await expectOpaqueDenial(await aggregate(acting));
      await expectOpaqueDenial(await assessment(acting));
      await expectOpaqueDenial(await createExport(acting));
    }

    // The academic record itself was never read: no export record exists, and no
    // identifiable row was ever returned to either caller.
    expect(await reportExportRows(admin)).toEqual([]);
  }, 240000);

  it('suppresses a small cohort cell by cell and states the limit instead of claiming anonymity', async () => {
    // Two enrolled students: below the threshold of five.
    const small = (await aggregate(manager)).body as Aggregate;
    expect(small.threshold).toBe(5);
    expect(small.counts.enrolled).toEqual({ suppressed: true, value: null });
    expect(small.counts.published).toEqual({ suppressed: true, value: null });
    // The derived split is hidden too, so `total - shown` cannot recover it.
    expect(small.counts.pending).toEqual({ suppressed: true, value: null });
    expect(small.meanScore).toEqual({ suppressed: true, value: null });
    expect(small.notice).toMatch(/not claimed to be anonymous/i);

    // The published statement travels with the report rather than living only in
    // documentation.
    expect(small.requirement).toMatch(/small cohort/i);
    expect(small.requirement).toMatch(/not anonymisation/i);

    // Grow the cohort to the threshold: the *enrolled* cell appears as itself.
    // Three people are already enrolled (two students and the linked teacher), so
    // two more reach exactly five.
    for (const name of ['third', 'fourth']) {
      const extra = await actor(`Synthetic ${name} reported student`);
      await enroll(extra, offeringId);
    }
    const grown = (await aggregate(manager)).body as Aggregate;
    expect(grown.counts.enrolled).toEqual({ suppressed: false, value: 5 });
    // Every other cell is judged on its *own* group, not on the cohort size. One
    // published mark is a group of one, so it stays withheld even next to a
    // publishable five, and the pending split stays hidden because one of its
    // inputs is hidden.
    expect(grown.counts.published).toEqual({ suppressed: true, value: null });
    expect(grown.counts.pending).toEqual({ suppressed: true, value: null });
    expect(grown.counts.amended).toEqual({ suppressed: true, value: null });
    expect(grown.meanScore).toEqual({ suppressed: true, value: null });

    // A larger cohort does not un-hide a small cell: growing the delivery further
    // moves only the cell that describes it.
    for (const name of ['fifth', 'sixth', 'seventh', 'eighth']) {
      const extra = await actor(`Synthetic ${name} reported student`);
      await enroll(extra, offeringId);
    }
    const larger = (await aggregate(manager)).body as Aggregate;
    expect(larger.counts.enrolled).toEqual({ suppressed: false, value: 9 });
    expect(larger.counts.published).toEqual({ suppressed: true, value: null });
    expect(larger.counts.pending).toEqual({ suppressed: true, value: null });
    // The withheld cells carry no number at all, so a reader cannot tell whether
    // the hidden group was empty or just small.
    for (const cell of [
      larger.counts.published,
      larger.counts.pending,
      larger.counts.amended,
      larger.meanScore,
    ]) {
      expect(cell.suppressed).toBe(true);
      expect(cell.value).toBeNull();
    }
  }, 240000);

  it('shows the amended revision in the identifiable report rather than the superseded one', async () => {
    await publishFirstResult();
    const before = (await assessment(instructor)).body as Roster;
    const first = before.items.find(
      (entry) => entry.personId === student.personId,
    )!;
    expect(first.publishedRevision).toBe(1);
    expect(first.score).toBe(72);
    expect(first.amended).toBe(false);

    // Append a genuine revision 2 through the approved-amendment path, written as
    // the migration identity because this spec is not re-testing #20's decision
    // flow. The guard still requires an approved amendment with an exact payload.
    const grade = (
      await admin.query(
        'SELECT id FROM grade WHERE assignment_id=$1 AND enrollment_id=$2',
        [assignmentId, enrollmentId],
      )
    ).rows[0].id as string;
    const amendmentId = await seedAmendment(admin, {
      gradeId: grade,
      assignmentId,
      enrollmentId,
      personId: student.personId,
      offeringId,
      attemptId,
      proposedScore: 85,
      proposedFeedback: 'Awarded the upper band after review.',
      requestedBy: instructor.userId,
    });
    await admin.query(
      `UPDATE grade_amendment SET status='APPROVED', version=1,
         decided_by=$2, decided_at=clock_timestamp(), resulting_revision=2
       WHERE id=$1`,
      [amendmentId, coordinator.userId],
    );
    await seedPublication(admin, {
      gradeId: grade,
      assignmentId,
      enrollmentId,
      personId: student.personId,
      offeringId,
      attemptId,
      publishedBy: coordinator.userId,
      revision: 2,
      score: 85,
      feedback: 'Awarded the upper band after review.',
      maximumScore: 100,
      amendmentId,
    });

    const after = (await assessment(instructor)).body as Roster;
    const amended = after.items.find(
      (entry) => entry.personId === student.personId,
    )!;
    expect(amended.publishedRevision).toBe(2);
    expect(amended.score).toBe(85);
    expect(amended.amended).toBe(true);
    expect(amended.revisionCount).toBe(2);
    // The stale revision is not what the report shows.
    expect(amended.score).not.toBe(72);

    // The export carries the same value, so a download cannot show a stale mark.
    const id = await exportIdOf(instructor);
    const file = await download(instructor, id);
    expect(file.status).toBe(200);
    expect(file.text).toContain('"85"');
    expect(file.text).not.toContain('"72"');

    // A withdrawn student leaves the report: keeping history is not authority to
    // keep listing them as current.
    await admin.query("UPDATE enrollment SET status='WITHDRAWN' WHERE id=$1", [
      enrollmentId,
    ]);
    const afterWithdrawal = (await assessment(instructor)).body as Roster;
    expect(
      afterWithdrawal.items.some(
        (entry) => entry.personId === student.personId,
      ),
    ).toBe(false);
  }, 240000);

  it('authorizes generation and download separately and closes the very next request after revocation while the record survives', async () => {
    await publishFirstResult();
    const created = await createExport(instructor);
    expect(created.status).toBe(201);
    const exportId = (created.body as ExportCreated).export.id;

    // The oversight record says who, which view, how many rows and when — and
    // carries no student name, mark or body.
    const [record] = await reportExportRows(admin);
    expect(record).toMatchObject({
      id: exportId,
      view: 'ASSESSMENT_ROSTER',
      assignmentId,
      offeringId,
      requestedBy: instructor.userId,
      rowCount: 3,
    });
    const [artifact] = await reportExportBodyRows(admin);
    expect(artifact!.exportId).toBe(exportId);
    expect(artifact!.body).toContain('personId,displayName');
    // The digest is of the stored bytes, so the record can prove what was issued.
    expect(record!.contentSha256).toBe(
      createHash('sha256').update(artifact!.body, 'utf8').digest('hex'),
    );

    // The two audit events are separate facts: bytes were generated, and bytes
    // were retrieved. Neither carries the body or a personal value.
    const generated = await admin.query(
      `SELECT action, outcome, actor_id AS "actorId" FROM audit_event
        WHERE action='report.exported' AND target_id=$1`,
      [exportId],
    );
    expect(generated.rows).toEqual([
      {
        action: 'report.exported',
        outcome: 'success',
        actorId: instructor.userId,
      },
    ]);

    const served = await download(instructor, exportId);
    expect(served.status).toBe(200);
    expect(served.headers['content-type']).toContain('text/csv');
    expect(served.headers['content-disposition']).toContain('attachment');
    expect(served.headers['x-content-type-options']).toBe('nosniff');
    expect(served.headers['cache-control']).toBe('private, no-store');
    expect(served.text).toBe(artifact!.body);
    const retrieved = await admin.query(
      `SELECT action, actor_id AS "actorId" FROM audit_event
        WHERE action='report.downloaded' AND target_id=$1`,
      [exportId],
    );
    expect(retrieved.rows).toEqual([
      { action: 'report.downloaded', actorId: instructor.userId },
    ]);

    // Revoke the export action between generation and download. The record and
    // its bytes survive; the *very next* download is refused.
    await admin.query(
      `UPDATE permission_grant SET revoked_at=clock_timestamp()
        WHERE action='report.export'
        AND assignment_id IN (
          SELECT id FROM role_assignment WHERE user_id=$1 AND revoked_at IS NULL
        )`,
      [instructor.userId],
    );
    await expectOpaqueDenial(await download(instructor, exportId));
    expect(await reportExportRows(admin)).toHaveLength(1);
    expect(await reportExportBodyRows(admin)).toHaveLength(1);

    // Restoring the action restores the download, which proves the refusal was
    // about authority rather than the artifact.
    await seedPrivateFileGrant(admin, {
      userId: instructor.userId,
      role: 'instructor',
      action: 'report.export',
      resourceKind: privilegePermissionKind('report.export'),
      offeringId,
      organizationId: university,
    });
    expect((await download(instructor, exportId)).status).toBe(200);

    // Revocation between listing and *export* is refused on the export itself.
    await admin.query(
      `UPDATE permission_grant SET revoked_at=clock_timestamp()
        WHERE action='report.export'
        AND assignment_id IN (
          SELECT id FROM role_assignment WHERE user_id=$1 AND revoked_at IS NULL
        )`,
      [instructor.userId],
    );
    await expectOpaqueDenial(await createExport(instructor));
    expect(await reportExportRows(admin)).toHaveLength(1);
  }, 240000);

  it('refuses a foreign, unknown or expired export identifier identically and only serves the generator', async () => {
    await publishFirstResult();
    const mine = await exportIdOf(instructor);

    // A different account may not download it, and the refusal is the same as an
    // identifier that does not exist.
    const foreign = await download(coordinator, mine);
    await expectOpaqueDenial(foreign);
    const unknown = await download(coordinator, randomUUID());
    await expectOpaqueDenial(unknown);
    expect(foreign.body).toEqual(unknown.body);

    // Expiry is a second, independent bound, and the schema refuses to *create*
    // an already-expired record at all (`A report export must not be born
    // expired`). The reachable state is therefore a record whose window elapses,
    // so this seeds exactly that: the same reviewed view and the same artifact,
    // written with a two-second window, and waits for it to pass.
    const artifactBody = (await reportExportBodyRows(admin))[0]!.body;
    const expiring = randomUUID();
    await admin.query(
      `INSERT INTO report_export(
         id, view, assignment_id, offering_id, requested_by, row_count,
         content_sha256, expires_at
       ) VALUES ($1,'ASSESSMENT_ROSTER',$2,$3,$4,$5,$6,
         clock_timestamp() + interval '2 seconds')`,
      [
        expiring,
        assignmentId,
        offeringId,
        instructor.userId,
        1,
        createHash('sha256').update(artifactBody, 'utf8').digest('hex'),
      ],
    );
    await admin.query(
      'INSERT INTO report_export_body(export_id, content_text) VALUES ($1,$2)',
      [expiring, artifactBody],
    );
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await expectOpaqueDenial(await download(instructor, expiring));
    // Both records and both artifacts survive: expiry closes the download, it
    // does not erase the evidence that one was generated.
    expect(await reportExportRows(admin)).toHaveLength(2);
    expect(await reportExportBodyRows(admin)).toHaveLength(2);

    // The window bound is a CHECK, not a convention: a record that would sit
    // downloadable for more than a day is refused by the database.
    await expect(
      admin.query(
        `INSERT INTO report_export(
           id, view, assignment_id, offering_id, requested_by, row_count,
           content_sha256, expires_at
         ) VALUES ($1,'ASSESSMENT_ROSTER',$2,$3,$4,1,$5,
           clock_timestamp() + interval '25 hours')`,
        [
          randomUUID(),
          assignmentId,
          offeringId,
          instructor.userId,
          createHash('sha256').update(artifactBody, 'utf8').digest('hex'),
        ],
      ),
    ).rejects.toThrow(/violates check constraint/);

    // Neither table can be rewritten or erased by the application role.
    for (const [statement, message] of [
      [
        'UPDATE report_export SET row_count=0 WHERE id=$1',
        /permission denied|immutable/,
      ],
      ['DELETE FROM report_export WHERE id=$1', /permission denied|immutable/],
      [
        "UPDATE report_export_body SET content_text='forged' WHERE export_id=$1",
        /permission denied|immutable/,
      ],
      [
        'DELETE FROM report_export_body WHERE export_id=$1',
        /permission denied|immutable/,
      ],
    ] as const) {
      await expect(asRuntimeRole(statement, [mine])).rejects.toThrow(message);
    }
    // The migration identity is refused too, because the guard itself refuses it.
    await expect(
      admin.query(
        "UPDATE report_export_body SET content_text='forged' WHERE export_id=$1",
        [mine],
      ),
    ).rejects.toThrow(/immutable/);
    await expect(
      admin.query('DELETE FROM report_export WHERE id=$1', [mine]),
    ).rejects.toThrow(/immutable/);
  }, 240000);

  it('rolls the export back when the mandatory audit write fails', async () => {
    await publishFirstResult();
    await admin.query('REVOKE INSERT ON audit_event FROM aegis_api');
    try {
      expect((await createExport(instructor)).status).toBe(500);
    } finally {
      await admin.query('GRANT INSERT ON audit_event TO aegis_api');
    }
    // The record, the artifact and the audit row are one transaction: no failed
    // audit leaves a downloadable artifact behind.
    expect(await reportExportRows(admin)).toEqual([]);
    expect(await reportExportBodyRows(admin)).toEqual([]);

    // The same export succeeds once the audit can be written.
    const id = await exportIdOf(instructor);
    expect((await download(instructor, id)).status).toBe(200);
  }, 240000);

  it('requires MFA, session CSRF, the exact origin and strict bounded input', async () => {
    await publishFirstResult();

    // A session without the CSRF token or with a foreign origin never reaches the
    // controller.
    const noCsrf = await instructor.browser
      .post('/api/reports/exports')
      .set('origin', origin)
      .send({ view: 'ASSESSMENT_ROSTER', assignmentId });
    expect(noCsrf.status).toBe(403);
    const csrf = (await instructor.browser.get('/api/auth/csrf')).body
      .csrfToken;
    const foreignOrigin = await instructor.browser
      .post('/api/reports/exports')
      .set('origin', 'http://127.0.0.1:9999')
      .set('x-csrf-token', csrf)
      .send({ view: 'ASSESSMENT_ROSTER', assignmentId });
    expect(foreignOrigin.status).toBe(403);
    expect(await reportExportRows(admin)).toEqual([]);

    // The export body names exactly one supported view and one assignment. A
    // format, a column list, an offering, a person, a filter or a limit is a
    // strict-schema refusal rather than a promise the product does not keep.
    for (const extra of [
      { format: 'xlsx' },
      { columns: ['personId'] },
      { offeringId },
      { personId: student.personId },
      { personIds: [student.personId] },
      { filter: 'all' },
      { limit: 1000 },
      { sort: 'score' },
      { view: 'EVERYTHING' },
      { view: 'assessment_roster' },
      { assignmentId: 'not-a-uuid' },
    ])
      expect(
        (
          await instructor.post('/api/reports/exports', {
            view: 'ASSESSMENT_ROSTER',
            assignmentId,
            ...extra,
          })
        ).status,
      ).toBe(400);
    for (const missing of ['view', 'assignmentId']) {
      const partial: Record<string, unknown> = {
        view: 'ASSESSMENT_ROSTER',
        assignmentId,
      };
      delete partial[missing];
      expect(
        (await instructor.post('/api/reports/exports', partial)).status,
      ).toBe(400);
    }

    // The read routes are UUID-checked and the catalogue is bounded.
    await instructor.browser
      .get('/api/reports/aggregate/not-a-uuid')
      .expect(400);
    await instructor.browser
      .get(`/api/reports/assessment?assignmentId=not-a-uuid`)
      .expect(400);
    await instructor.browser.get('/api/reports/assessment').expect(400);
    for (const query of ['limit=0', 'limit=51', 'after=not-a-uuid'])
      await instructor.browser.get(`/api/reports?${query}`).expect(400);
    await instructor.browser
      .get(`/api/reports/exports/not-a-uuid/download`)
      .expect(400);

    // An unauthenticated caller never reaches a controller at all.
    const anonymous = request(runtime.application.getHttpServer());
    await anonymous.get('/api/reports').expect(403);
    await anonymous.get(`/api/reports/aggregate/${assignmentId}`).expect(403);
    await anonymous
      .get(`/api/reports/assessment?assignmentId=${assignmentId}`)
      .expect(403);
    await anonymous
      .post('/api/reports/exports')
      .set('origin', origin)
      .send({ view: 'ASSESSMENT_ROSTER', assignmentId })
      .expect(403);

    // A caller with no reporting action is refused the catalogue rather than
    // handed an empty, successful list.
    await expectOpaqueDenial(await catalogue(student));

    // No refusal above created an export.
    expect(await reportExportRows(admin)).toEqual([]);
  }, 240000);

  it('bounds the identifiable page with a real keyset continuation and no count of unseen rows', async () => {
    await publishFirstResult();
    // The delivery has three live enrollments (two students and a teacher who is
    // also enrolled), so a bound of two leaves a genuine continuation.
    const first = (await assessment(instructor, assignmentId, '&limit=2'))
      .body as Roster;
    expect(first.items).toHaveLength(2);
    expect(first.truncated).toBe(true);
    expect(first.next).toBe(first.items[1]!.personId);

    const second = (
      await assessment(instructor, assignmentId, `&limit=2&after=${first.next}`)
    ).body as Roster;
    expect(second.items).toHaveLength(1);
    expect(second.items[0]!.personId).not.toBe(first.items[0]!.personId);
    expect(second.items[0]!.personId).not.toBe(first.items[1]!.personId);
    // The last page reports no continuation rather than a total count.
    expect(second.truncated).toBe(false);
    expect(second.next).toBeNull();

    // The cursor is a person identifier, not an offset: a syntactically valid but
    // unissued value yields the rows after it rather than an error or a count.
    const beyond = (
      await assessment(
        instructor,
        assignmentId,
        `&limit=2&after=${randomUUID()}`,
      )
    ).body as Roster;
    expect(Array.isArray(beyond.items)).toBe(true);
    expect(beyond).not.toHaveProperty('total');
    expect(beyond).not.toHaveProperty('count');
  }, 240000);

  it('refuses every unsupported report shape and never exposes a generic export', async () => {
    await publishFirstResult();
    const csrf = (await instructor.browser.get('/api/auth/csrf')).body
      .csrfToken;
    // There is no route that exports a table, a filter or an arbitrary scope.
    for (const [method, path] of [
      ['get', '/api/reports/exports'],
      ['get', '/api/reports/export'],
      ['post', '/api/reports/export'],
      ['get', '/api/reports/roster'],
      ['post', '/api/reports/aggregate'],
      ['post', '/api/reports/assessment'],
      ['get', '/api/reports/catalogue'],
      ['get', `/api/reports/exports/${randomUUID()}`],
    ] as const) {
      const response = await instructor.browser[method](path)
        .set('origin', origin)
        .set('x-csrf-token', csrf);
      expect([400, 403, 404, 405]).toContain(response.status);
      // Nothing above ever answered with report rows or a file.
      expect(response.headers['content-disposition']).toBeUndefined();
    }
  }, 240000);

  async function asRuntimeRole(sql: string, values: unknown[]) {
    const client = await runtimePool.connect();
    try {
      return await client.query(sql, values);
    } finally {
      client.release();
    }
  }
});
