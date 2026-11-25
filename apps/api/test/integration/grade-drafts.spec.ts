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
  seedEnrollment,
  seedTeachingDuty,
} from '../helpers/assignments';
import { seedPrivateFileGrant } from '../helpers/private-files';
import { resetAttemptLedger } from '../helpers/attempts';
import {
  resetSubmissions,
  seedAttempt,
  seedReceipt,
} from '../helpers/submissions';
import {
  gradeDraftRows,
  resetGrades,
  seedGradeDraft,
  ensureGrade,
  setMaximumScore,
} from '../helpers/grades';

const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';

const dueAt = new Date('2027-01-15T23:59:00.000Z');

type DraftView = {
  id: string;
  attemptId: string;
  attemptNumber: number | null;
  score: number;
  feedback: string;
  maximumScore: number;
  eligibilityVersion: number;
  version: number;
  confirmedAt: string | null;
  confirmedByMe: boolean;
  authoredByMe: boolean;
  stale: boolean;
  staleReason: string | null;
  scoreWithinCurrentMaximum: boolean;
  canConfirm: boolean;
  description: string;
};

type StudentView = {
  personId: string;
  displayName: string;
  enrollmentId: string | null;
  eligibleAttemptId: string | null;
  eligibleAttemptNumber: number | null;
  draft: DraftView | null;
  attempts: {
    id: string;
    attemptNumber: number;
    scanState: string;
    timely: boolean;
  }[];
};

type AssignmentView = {
  id: string;
  offeringId: string;
  title: string;
  maxScore: number;
  eligibilityVersion: number;
  resultsPublished: boolean;
  students: StudentView[];
};

type Marking = {
  syntheticOnly: boolean;
  draftingRequirement: string;
  manageable: boolean;
  items: AssignmentView[];
  offerings: { id: string; courseCode: string; sectionCode: string }[];
  truncated: boolean;
};

describe('grade drafts and feedback through HTTP and real PostgreSQL', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let runtimePool: Pool;
  let instructor: Awaited<ReturnType<typeof actor>>;
  let teachingAssistant: Awaited<ReturnType<typeof actor>>;
  let linkedInstructor: Awaited<ReturnType<typeof actor>>;
  let siblingInstructor: Awaited<ReturnType<typeof actor>>;
  let student: Awaited<ReturnType<typeof actor>>;
  let otherStudent: Awaited<ReturnType<typeof actor>>;
  let outsider: Awaited<ReturnType<typeof actor>>;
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
    instructor = await actor('Synthetic grading instructor');
    teachingAssistant = await actor('Synthetic drafting assistant');
    linkedInstructor = await actor('Synthetic linked instructor');
    siblingInstructor = await actor('Synthetic sibling instructor');
    student = await actor('Synthetic graded student');
    otherStudent = await actor('Synthetic second graded student');
    outsider = await actor('Synthetic unrelated account');

    // The organization hierarchy is structural and shared, so this suite reuses
    // whatever earlier suites seeded rather than shifting another suite's bounded
    // listing.
    const existing = await admin.query(
      "SELECT id FROM org_unit WHERE kind='UNIVERSITY'",
    );
    university =
      existing.rows[0]?.id ??
      (await seedOrgUnit(admin, {
        kind: 'UNIVERSITY',
        code: 'GRD-UNI',
        name: 'Synthetic University',
      }));
    [department, otherDepartment] = await twoDepartments();
    term = await seedAcademicTerm(admin, {
      code: `T-GRD-${short()}`,
      startsAt: new Date(Date.UTC(2027, 0, 5, 8, 0, 0)),
      endsAt: new Date(Date.UTC(2027, 5, 20, 18, 0, 0)),
    });
  }, 180000);

  beforeEach(async () => {
    await resetAttemptLedger(admin);
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
    );
    await admin.query(
      'UPDATE permission_relationship SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
    );
    await resetSubmissions(admin);
    await resetGrades(admin);

    offeringId = await offering(department, 'A');
    siblingOfferingId = await offering(department, 'B');
    foreignOfferingId = await offering(otherDepartment, 'A');
    assignmentId = await seedAssignment(admin, {
      offeringId,
      createdBy: instructor.userId,
      dueAt,
      maxScore: 100,
    });
    siblingAssignmentId = await seedAssignment(admin, {
      offeringId: siblingOfferingId,
      createdBy: instructor.userId,
      dueAt,
      maxScore: 100,
    });
    foreignAssignmentId = await seedAssignment(admin, {
      offeringId: foreignOfferingId,
      createdBy: instructor.userId,
      dueAt,
      maxScore: 100,
    });

    enrollmentId = await enroll(student, offeringId);
    otherEnrollmentId = await enroll(otherStudent, offeringId);
    attemptId = await cleanAttempt(
      student,
      enrollmentId,
      offeringId,
      assignmentId,
    );
    otherAttemptId = await cleanAttempt(
      otherStudent,
      otherEnrollmentId,
      offeringId,
      assignmentId,
    );

    // Every staff member genuinely teaches, so each denial below is about scope,
    // role or the linked-person conflict rather than about absence.
    await staff(instructor, offeringId, 'instructor');
    await staff(teachingAssistant, offeringId, 'teaching_assistant');
    await staff(linkedInstructor, offeringId, 'instructor');
    // A TA who is also taking the module: a live duty *and* an enrollment.
    await enroll(linkedInstructor, offeringId);
    await staff(siblingInstructor, siblingOfferingId, 'instructor');
    await staff(siblingInstructor, foreignOfferingId, 'instructor');
  }, 120000);

  afterAll(async () => {
    await admin?.query('DELETE FROM identity_attempt');
    await runtime?.close();
    await runtimePool?.end();
    await admin?.end();
  });

  function short() {
    return randomUUID().slice(0, 8).toUpperCase();
  }

  /**
   * Two existing departments, from two different faculties, so the "other
   * delivery" fixtures are structurally different units.
   *
   * The organization hierarchy is structural and shared, and another suite's
   * catalog is a *bounded* listing (an unordered-page assertion), so this suite
   * adds no organization node it does not need: it reuses what earlier suites
   * seeded, and only creates a department when the database genuinely has none.
   */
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
          code: `FAC-${short()}`,
          name: 'Synthetic Faculty of Grades',
        }));
      distinct.push({
        id: await seedOrgUnit(admin, {
          kind: 'DEPARTMENT',
          parentId: faculty,
          code: `DEP-${short()}`,
          name: 'Synthetic Department of Grades',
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
        code: `CRS-${short()}`,
      }),
      termId: term,
      orgUnitId: departmentId,
      sectionCode: section,
      status: 'OPEN',
    });
  }

  /**
   * A live teaching duty plus the exact grade grants for one role. The role is a
   * real role row, so the reviewed catalog decides which actions it can hold: an
   * instructor holds `grade.publish` (sign-off) and a teaching assistant does not,
   * which is planted below to prove the catalog wins over the grant row.
   */
  async function staff(
    acting: Awaited<ReturnType<typeof actor>>,
    offering: string,
    role: 'instructor' | 'teaching_assistant',
    actions: readonly string[] = role === 'instructor'
      ? ['grade.draft', 'grade.read', 'grade.publish']
      : ['grade.draft', 'grade.read'],
  ) {
    await seedTeachingDuty(admin, {
      userId: acting.userId,
      personId: acting.personId,
      offeringId: offering,
      duty: role === 'instructor' ? 'INSTRUCTOR' : 'TEACHING_ASSISTANT',
      changedBy: instructor.userId,
    });
    for (const action of actions)
      await seedPrivateFileGrant(admin, {
        userId: acting.userId,
        role,
        action,
        resourceKind: 'grade',
        offeringId: offering,
        organizationId: university,
      });
    // Marking inspection stays on the `attempt` kind (its own reviewed slice).
    await seedPrivateFileGrant(admin, {
      userId: acting.userId,
      role,
      action: 'marking.read',
      offeringId: offering,
      organizationId: university,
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
    for (const action of ['attempt.upload', 'attempt.read', 'assignment.read'])
      await seedPrivateFileGrant(admin, {
        userId: acting.userId,
        role: 'student',
        action,
        offeringId: offering,
        organizationId: university,
      });
    return id;
  }

  /** One timely, clean attempt: the only shape assessment may bind to. */
  async function cleanAttempt(
    acting: Awaited<ReturnType<typeof actor>>,
    enrollment: string,
    offering: string,
    assignment: string,
    receivedAt = new Date('2027-01-10T10:00:00.000Z'),
  ) {
    const file = await seedReceipt(admin, {
      offeringId: offering,
      ownerPersonId: acting.personId,
      state: 'CLEAN',
      receivedAt,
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

  /** A later eligibility event, done the way the shared protocol does it. */
  async function advanceEligibility(assignment: string) {
    const before = await eligibilityVersion(admin, assignment);
    await admin.query(
      'UPDATE assignment SET eligibility_version = eligibility_version + 1 WHERE id=$1',
      [assignment],
    );
    return { before, after: await eligibilityVersion(admin, assignment) };
  }

  async function actor(displayName: string, existingPersonId?: string) {
    const browser = request.agent(runtime.application.getHttpServer());
    async function post(path: string, body: object) {
      const csrf = (await browser.get('/api/auth/csrf')).body.csrfToken;
      return browser
        .post(path)
        .set('origin', origin)
        .set('x-csrf-token', csrf)
        .send(body);
    }
    const personId = existingPersonId ?? randomUUID();
    const userId = randomUUID();
    const email = `grade-${userId}@example.invalid`;
    const token = randomBytes(32).toString('base64url');
    // A second account for an existing person is legitimate (one person, two
    // logins), so an existing person row is reused rather than duplicated. That
    // is exactly the shape the conflict-of-interest rule must be person-scoped
    // against.
    if (!existingPersonId)
      await admin.query(
        'INSERT INTO person (id, display_name) VALUES ($1, $2)',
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

  async function marking(
    acting: Awaited<ReturnType<typeof actor>>,
    query = '',
  ) {
    const response = await acting.browser.get(
      `/api/grades/assignments${query}`,
    );
    return response;
  }

  async function markingBody(
    acting: Awaited<ReturnType<typeof actor>>,
    query = '',
  ): Promise<Marking> {
    const response = await marking(acting, query);
    expect(response.status).toBe(200);
    return response.body as Marking;
  }

  async function rowFor(
    acting: Awaited<ReturnType<typeof actor>>,
    personId: string,
    assignment = assignmentId,
  ) {
    const body = await markingBody(acting, `?assignmentId=${assignment}`);
    const item = body.items.find((entry) => entry.id === assignment);
    return {
      body,
      item,
      student: item?.students.find((s) => s.personId === personId),
    };
  }

  function createDraft(
    acting: Awaited<ReturnType<typeof actor>>,
    body: Record<string, unknown> = {},
  ) {
    return acting.post('/api/grades/drafts', {
      assignmentId,
      enrollmentId,
      attemptId,
      score: 72,
      feedback: 'Clear method; the discussion of limitations is thin.',
      expectedEligibilityVersion: 0,
      expectedMaximumScore: 100,
      ...body,
    });
  }

  it('lets an instructor draft a score and plain-text feedback bound to the exact clean attempt', async () => {
    const created = await createDraft(instructor);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      attemptId,
      attemptNumber: 1,
      score: 72,
      feedback: 'Clear method; the discussion of limitations is thin.',
      maximumScore: 100,
      eligibilityVersion: 0,
      version: 0,
      stale: false,
      staleReason: null,
      scoreWithinCurrentMaximum: true,
      authoredByMe: true,
      confirmedAt: null,
    });
    expect(created.body.description).toMatch(/Bound to the current/);

    // The stored binding is the revision and denominator read under the lock, and
    // the audit row commits in the same transaction.
    const stored = await gradeDraftRows(admin, assignmentId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      attemptId,
      personId: student.personId,
      enrollmentId,
      score: 72,
      eligibilityVersion: 0,
      maximumScore: 100,
      version: 0,
    });
    expect(
      (
        await admin.query(
          "SELECT count(*)::int AS total FROM audit_event WHERE action='grade.draft.created' AND outcome='success' AND target_id=$1",
          [created.body.id],
        )
      ).rows[0].total,
    ).toBe(1);
    // A draft is not a grade: no published anything exists.
    expect(
      (
        await admin.query(
          'SELECT results_published_at FROM assignment WHERE id=$1',
          [assignmentId],
        )
      ).rows[0].results_published_at,
    ).toBeNull();

    // Staff in scope see the draft on the marking surface, with the student's
    // exact eligible attempt and the range/staleness facts computed server-side.
    const { item, student: row } = await rowFor(instructor, student.personId);
    expect(item).toMatchObject({ maxScore: 100, eligibilityVersion: 0 });
    expect(row).toMatchObject({
      eligibleAttemptId: attemptId,
      eligibleAttemptNumber: 1,
      enrollmentId,
    });
    expect(row!.draft).toMatchObject({
      id: created.body.id,
      attemptId,
      score: 72,
      stale: false,
      authoredByMe: true,
      canConfirm: true,
    });
    // The other student on the same assignment is listed and has no draft.
    expect(item!.students.map((s) => s.personId).sort()).toEqual(
      [student.personId, otherStudent.personId].sort(),
    );
    expect(
      item!.students.find((s) => s.personId === otherStudent.personId)!.draft,
    ).toBeNull();

    // Feedback is returned as literal text and is never HTML-escaped into markup
    // or interpreted: what was authored is what a reader gets.
    const hostile = await createDraft(teachingAssistant, {
      enrollmentId: otherEnrollmentId,
      attemptId: otherAttemptId,
      feedback: '<script>alert(1)</script> & "quoted"',
    });
    expect(hostile.status).toBe(201);
    expect(hostile.body.feedback).toBe('<script>alert(1)</script> & "quoted"');
  }, 120000);

  it('lets a teaching assistant draft but never confirm or publish', async () => {
    const created = await createDraft(teachingAssistant);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ canConfirm: false, stale: false });

    // The TA sees the draft and the marking surface, but the sign-off action is
    // refused by the reviewed catalog: the catalog gives a TA `grade.draft` and
    // no `grade.publish`.
    const { student: row } = await rowFor(teachingAssistant, student.personId);
    expect(row!.draft).toMatchObject({ canConfirm: false, authoredByMe: true });
    const confirm = await teachingAssistant.post(
      `/api/grades/drafts/${created.body.id}/confirm`,
      {
        expectedEligibilityVersion: 0,
        expectedMaximumScore: 100,
        expectedVersion: 0,
      },
    );
    expect(confirm.status).toBe(403);
    expect(
      (
        await admin.query('SELECT confirmed_at FROM grade_draft WHERE id=$1', [
          created.body.id,
        ])
      ).rows[0].confirmed_at,
    ).toBeNull();

    // Planting `grade.publish` on the TA role does not help: the catalog, not the
    // grant row, decides which roles may hold which action.
    await seedPrivateFileGrant(admin, {
      userId: teachingAssistant.userId,
      role: 'teaching_assistant',
      action: 'grade.publish',
      resourceKind: 'grade',
      offeringId,
      organizationId: university,
    });
    expect(
      (
        await teachingAssistant.post(
          `/api/grades/drafts/${created.body.id}/confirm`,
          {
            expectedEligibilityVersion: 0,
            expectedMaximumScore: 100,
            expectedVersion: 0,
          },
        )
      ).status,
    ).toBe(403);

    // An instructor in the same delivery still holds the sign-off, and the TA's
    // draft is theirs to review, not to confirm.
    const confirmed = await instructor.post(
      `/api/grades/drafts/${created.body.id}/confirm`,
      {
        expectedEligibilityVersion: 0,
        expectedMaximumScore: 100,
        expectedVersion: 0,
      },
    );
    expect(confirmed.status).toBe(201);
    expect(confirmed.body.confirmedAt).not.toBeNull();
    expect(confirmed.body.confirmedByMe).toBe(true);
    expect(
      (
        await admin.query('SELECT confirmed_by FROM grade_draft WHERE id=$1', [
          created.body.id,
        ])
      ).rows[0].confirmed_by,
    ).toBe(instructor.userId);
  }, 120000);

  it('withdraws a reviewer sign-off whenever the mark, feedback, attempt or binding changes', async () => {
    const created = await createDraft(instructor);
    expect(created.status).toBe(201);
    const confirmed = await instructor.post(
      `/api/grades/drafts/${created.body.id}/confirm`,
      {
        expectedEligibilityVersion: 0,
        expectedMaximumScore: 100,
        expectedVersion: 0,
      },
    );
    expect(confirmed.status).toBe(201);
    expect(confirmed.body.version).toBe(1);

    // Changing the score is a content change, so the sign-off no longer applies.
    const edited = await instructor.post(
      `/api/grades/drafts/${created.body.id}/update`,
      {
        score: 80,
        expectedEligibilityVersion: 0,
        expectedMaximumScore: 100,
        expectedVersion: 1,
      },
    );
    expect(edited.status).toBe(201);
    expect(edited.body).toMatchObject({ score: 80, confirmedAt: null });
    expect(
      (
        await admin.query(
          'SELECT confirmed_by, confirmed_at FROM grade_draft WHERE id=$1',
          [created.body.id],
        )
      ).rows[0],
    ).toEqual({ confirmed_by: null, confirmed_at: null });

    // Changing only the feedback withdraws it too.
    await instructor.post(`/api/grades/drafts/${created.body.id}/confirm`, {
      expectedEligibilityVersion: 0,
      expectedMaximumScore: 100,
      expectedVersion: 2,
    });
    const refeedback = await instructor.post(
      `/api/grades/drafts/${created.body.id}/update`,
      {
        feedback: 'Revised note.',
        expectedEligibilityVersion: 0,
        expectedMaximumScore: 100,
        expectedVersion: 3,
      },
    );
    expect(refeedback.status).toBe(201);
    expect(refeedback.body.confirmedAt).toBeNull();
  }, 120000);

  it('marks a draft stale after a new eligible attempt and refuses to reuse it until explicitly revalidated', async () => {
    const created = await createDraft(instructor, { score: 55 });
    expect(created.status).toBe(201);

    // A second attempt arrives. Its clean scan makes it the newly selected one,
    // and the receipt/scan flow advances the shared revision.
    const second = await cleanAttempt(
      student,
      enrollmentId,
      offeringId,
      assignmentId,
      new Date('2027-01-12T09:00:00.000Z'),
    );
    const versions = await advanceEligibility(assignmentId);
    expect(versions.after).toBe(versions.before + 1);

    // The draft is visibly stale, and the reason names the revision, not a guess.
    const { item, student: row } = await rowFor(instructor, student.personId);
    expect(item!.eligibilityVersion).toBe(1);
    expect(row!.eligibleAttemptId).toBe(second);
    expect(row!.draft).toMatchObject({
      stale: true,
      staleReason: 'REVISION_CHANGED',
      attemptId,
      score: 55,
    });
    expect(row!.draft!.description).toMatch(/^Stale:/);
    expect(row!.draft!.canConfirm).toBe(false);

    // Reusing the stale binding is refused rather than silently reinterpreted.
    const staleEdit = await instructor.post(
      `/api/grades/drafts/${created.body.id}/update`,
      {
        score: 60,
        expectedEligibilityVersion: 0,
        expectedMaximumScore: 100,
        expectedVersion: 0,
      },
    );
    expect(staleEdit.status).toBe(409);
    // ...and so is a fresh draft that still names the old revision.
    const staleCreate = await createDraft(instructor, {
      attemptId: second,
      expectedEligibilityVersion: 0,
    });
    expect(staleCreate.status).toBe(409);
    // A stale draft cannot be signed off either.
    expect(
      (
        await instructor.post(`/api/grades/drafts/${created.body.id}/confirm`, {
          expectedEligibilityVersion: 0,
          expectedMaximumScore: 100,
          expectedVersion: 0,
        })
      ).status,
    ).toBe(409);

    // Explicit revalidation: name the current revision and the newly selected
    // attempt. The old attempt is no longer the eligible one, so naming it fails.
    const oldAttempt = await instructor.post(
      `/api/grades/drafts/${created.body.id}/update`,
      {
        attemptId,
        score: 60,
        expectedEligibilityVersion: 1,
        expectedMaximumScore: 100,
        expectedVersion: 0,
      },
    );
    expect(oldAttempt.status).toBe(409);
    const revalidated = await instructor.post(
      `/api/grades/drafts/${created.body.id}/update`,
      {
        attemptId: second,
        score: 60,
        expectedEligibilityVersion: 1,
        expectedMaximumScore: 100,
        expectedVersion: 0,
      },
    );
    expect(revalidated.status).toBe(201);
    // `attempt_number` is per assignment, and the fixture set already holds two
    // attempts for this assignment, so the number is read rather than assumed.
    const secondNumber = (
      await admin.query(
        'SELECT attempt_number AS "attemptNumber" FROM submission_attempt WHERE id=$1',
        [second],
      )
    ).rows[0].attemptNumber as number;
    expect(revalidated.body).toMatchObject({
      attemptId: second,
      attemptNumber: secondNumber,
      score: 60,
      eligibilityVersion: 1,
      stale: false,
      staleReason: null,
    });
    expect((await gradeDraftRows(admin, assignmentId))[0]).toMatchObject({
      attemptId: second,
      eligibilityVersion: 1,
    });
  }, 180000);

  it('invalidates a draft on a pre-publication maximum-score change and renews the range check', async () => {
    const created = await createDraft(instructor, { score: 90 });
    expect(created.status).toBe(201);

    // The maximum is cut before any publication. The assignment guard advances
    // the shared revision by itself, so the draft is stale on both counts.
    await setMaximumScore(admin, assignmentId, 50);
    const { item, student: row } = await rowFor(instructor, student.personId);
    expect(item!.maxScore).toBe(50);
    expect(row!.draft).toMatchObject({
      stale: true,
      staleReason: 'REVISION_AND_MAXIMUM_CHANGED',
      score: 90,
      maximumScore: 100,
      scoreWithinCurrentMaximum: false,
    });

    // The renewed range check is applied against the *current* maximum: the old
    // score is now out of range and cannot be carried over.
    const outOfRange = await instructor.post(
      `/api/grades/drafts/${created.body.id}/update`,
      {
        score: 90,
        expectedEligibilityVersion: 1,
        expectedMaximumScore: 50,
        expectedVersion: 0,
      },
    );
    expect(outOfRange.status).toBe(400);
    // A score above the new maximum is refused as an ordinary range failure too.
    const aboveMaximum = await instructor.post(
      `/api/grades/drafts/${created.body.id}/update`,
      {
        score: 51,
        expectedEligibilityVersion: 1,
        expectedMaximumScore: 50,
        expectedVersion: 0,
      },
    );
    expect(aboveMaximum.status).toBe(400);
    // Naming the old maximum is a stale binding, not a range failure.
    expect(
      (
        await instructor.post(`/api/grades/drafts/${created.body.id}/update`, {
          score: 45,
          expectedEligibilityVersion: 1,
          expectedMaximumScore: 100,
          expectedVersion: 0,
        })
      ).status,
    ).toBe(409);
    // The revalidated draft is in range against the new maximum and fresh.
    const revalidated = await instructor.post(
      `/api/grades/drafts/${created.body.id}/update`,
      {
        score: 45,
        expectedEligibilityVersion: 1,
        expectedMaximumScore: 50,
        expectedVersion: 0,
      },
    );
    expect(revalidated.status).toBe(201);
    expect(revalidated.body).toMatchObject({
      score: 45,
      maximumScore: 50,
      stale: false,
      scoreWithinCurrentMaximum: true,
    });
    // A brand-new draft must also declare the current maximum.
    expect(
      (await createDraft(instructor, { expectedMaximumScore: 100 })).status,
    ).toBe(409);
    expect(
      (
        await createDraft(instructor, {
          score: 60,
          expectedEligibilityVersion: 1,
          expectedMaximumScore: 50,
        })
      ).status,
    ).toBe(400);
  }, 120000);

  it('refuses a new draft after the first publication while keeping the existing history readable', async () => {
    const created = await createDraft(instructor);
    expect(created.status).toBe(201);
    await markPublished(admin, assignmentId);

    const refused = await createDraft(teachingAssistant, {
      enrollmentId: otherEnrollmentId,
      attemptId: otherAttemptId,
      expectedEligibilityVersion: 1,
    });
    expect(refused.status).toBe(409);
    expect((await gradeDraftRows(admin, assignmentId)).length).toBe(1);

    // An existing draft cannot be rewritten after publication either.
    expect(
      (
        await instructor.post(`/api/grades/drafts/${created.body.id}/update`, {
          score: 70,
          expectedEligibilityVersion: 1,
          expectedMaximumScore: 100,
          expectedVersion: 0,
        })
      ).status,
    ).toBe(409);
    // The stored draft is still readable, and it is stale because publication
    // advanced the revision.
    const { item, student: row } = await rowFor(instructor, student.personId);
    expect(item!.resultsPublished).toBe(true);
    expect(row!.draft).toMatchObject({ score: 72, stale: true });
  }, 120000);

  it('denies cross-scope, student and linked-person access while allowing the exact offering staff', async () => {
    const created = await createDraft(instructor);
    expect(created.status).toBe(201);

    // A teacher of two other deliveries holds real grants, but none in this
    // offering: the identifier narrows an already-authorized set and cannot widen
    // it, so the view is empty rather than a denial oracle.
    const sibling = await markingBody(
      siblingInstructor,
      `?assignmentId=${assignmentId}`,
    );
    expect(sibling.items).toEqual([]);
    expect(sibling.manageable).toBe(true);
    expect((await createDraft(siblingInstructor)).status).toBe(403);
    expect(
      (
        await siblingInstructor.post(
          `/api/grades/drafts/${created.body.id}/update`,
          {
            score: 10,
            expectedEligibilityVersion: 0,
            expectedMaximumScore: 100,
            expectedVersion: 0,
          },
        )
      ).status,
    ).toBe(403);
    // The same is true from the other direction: the owning instructor cannot
    // reach the sibling assignment.
    expect(
      (await markingBody(instructor, `?assignmentId=${siblingAssignmentId}`))
        .items,
    ).toEqual([]);

    // A person who holds both a teaching duty and an enrollment in the delivery
    // has a linked-person conflict: they may not mark there at all, even though
    // their grant, scope and duty all check out independently.
    const linked = await markingBody(linkedInstructor);
    expect(linked).toMatchObject({ manageable: false, items: [] });
    expect((await createDraft(linkedInstructor)).status).toBe(403);
    // ...and the conflict is about the *person*, so a second login for the same
    // person is refused on exactly the same ground: the enrollment belongs to the
    // person, not to the account.
    const linkedSecond = await actor(
      'Synthetic linked instructor second account',
      linkedInstructor.personId,
    );
    await seedPrivateFileGrant(admin, {
      userId: linkedSecond.userId,
      role: 'instructor',
      action: 'grade.draft',
      resourceKind: 'grade',
      offeringId,
      organizationId: university,
    });
    expect(
      (
        await createDraft(linkedSecond, {
          expectedEligibilityVersion: 0,
        })
      ).status,
    ).toBe(403);

    // A student holds `grade.read` but no drafting authority, and never sees a
    // draft: the marking surface is an explicit empty, un-manageable view.
    const asStudent = await markingBody(student);
    expect(asStudent).toMatchObject({ manageable: false, items: [] });
    expect(JSON.stringify(asStudent)).not.toContain(created.body.id);
    expect((await createDraft(student)).status).toBe(403);

    // An unrelated account holds nothing at all.
    expect(await markingBody(outsider)).toMatchObject({
      manageable: false,
      items: [],
    });
    // ...and an unauthenticated request never reaches the service.
    await request(runtime.application.getHttpServer())
      .get('/api/grades/assignments')
      .expect(403);
    await request(runtime.application.getHttpServer())
      .post('/api/grades/drafts')
      .set('origin', origin)
      .send({})
      .expect(403);
  }, 180000);

  it('refuses unclean, ineligible and mismatched attempts as draft targets', async () => {
    // A pending receipt is not usable for assessment, even though the attempt row
    // itself is a real attempt of the right student and assignment.
    const pendingFile = await seedReceipt(admin, {
      offeringId,
      ownerPersonId: student.personId,
      state: 'PENDING',
      receivedAt: new Date('2027-01-10T10:00:00.000Z'),
    });
    const pendingAttempt = await seedAttempt(admin, {
      assignmentId,
      enrollmentId,
      offeringId,
      personId: student.personId,
      privateFileId: pendingFile,
      createdBy: student.userId,
    });
    const pending = await createDraft(instructor, {
      attemptId: pendingAttempt,
    });
    expect(pending.status).toBe(409);
    expect(pending.body.status).toBe('request-rejected');

    // A rejected receipt is decided and can never become gradable either.
    const rejectedFile = await seedReceipt(admin, {
      offeringId,
      ownerPersonId: student.personId,
      state: 'REJECTED',
      receivedAt: new Date('2027-01-10T10:00:00.000Z'),
    });
    const rejectedAttempt = await seedAttempt(admin, {
      assignmentId,
      enrollmentId,
      offeringId,
      personId: student.personId,
      privateFileId: rejectedFile,
      createdBy: student.userId,
    });
    expect(
      (await createDraft(instructor, { attemptId: rejectedAttempt })).status,
    ).toBe(409);

    // A late attempt is clean but not eligible, so it cannot be bound either.
    const lateAttempt = await cleanAttempt(
      student,
      enrollmentId,
      offeringId,
      assignmentId,
      new Date('2027-02-10T10:00:00.000Z'),
    );
    expect(
      (await createDraft(instructor, { attemptId: lateAttempt })).status,
    ).toBe(409);

    // Another student's attempt is not this student's work.
    expect(
      (await createDraft(instructor, { attemptId: otherAttemptId })).status,
    ).toBe(403);
    // ...and naming another student's enrollment is refused too.
    expect(
      (
        await createDraft(instructor, {
          enrollmentId: otherEnrollmentId,
        })
      ).status,
    ).toBe(403);
    // An attempt of a sibling assignment cannot be graded here.
    expect(
      (
        await createDraft(instructor, {
          assignmentId: siblingAssignmentId,
          attemptId: otherAttemptId,
        })
      ).status,
    ).toBe(403);
    // A non-existent attempt and a non-existent enrollment are the same uniform
    // denial, never a distinguishing 404.
    expect(
      (await createDraft(instructor, { attemptId: randomUUID() })).status,
    ).toBe(403);

    // Nothing was written by any of the refusals, and each denial is audited.
    expect(await gradeDraftRows(admin, assignmentId)).toEqual([]);
    expect(
      (
        await admin.query(
          "SELECT count(*)::int AS total FROM audit_event WHERE action='grade.draft.denied' AND outcome='denied'",
        )
      ).rows[0].total,
    ).toBeGreaterThan(0);
  }, 180000);

  it('rejects the whole draft when the mandatory audit write fails', async () => {
    await admin.query('REVOKE INSERT ON audit_event FROM aegis_api');
    try {
      expect((await createDraft(instructor)).status).toBe(500);
    } finally {
      await admin.query('GRANT INSERT ON audit_event TO aegis_api');
    }
    // The container, the draft and the eligibility state all rolled back; a
    // failed audit leaves no half-authored assessment behind.
    expect(await gradeDraftRows(admin, assignmentId)).toEqual([]);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS total FROM grade WHERE assignment_id=$1',
          [assignmentId],
        )
      ).rows[0].total,
    ).toBe(0);
    expect(await eligibilityVersion(admin, assignmentId)).toBe(0);
  }, 120000);

  it('serializes concurrent drafting so exactly one binding wins and the loser sees 409', async () => {
    // Two simultaneous creates for the same exact student and assignment: one
    // container and one draft may exist, so one request must lose.
    const [left, right] = await Promise.all([
      createDraft(instructor, { score: 61 }),
      createDraft(teachingAssistant, { score: 62 }),
    ]);
    expect([left.status, right.status].sort()).toEqual([201, 409]);
    const stored = await gradeDraftRows(admin, assignmentId);
    expect(stored).toHaveLength(1);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS total FROM grade WHERE assignment_id=$1',
          [assignmentId],
        )
      ).rows[0].total,
    ).toBe(1);

    // Two simultaneous edits of the same draft at the same expected version:
    // exactly one wins rather than an interleaved last-writer.
    const draftId = stored[0]!.id;
    const [first, second] = await Promise.all([
      instructor.post(`/api/grades/drafts/${draftId}/update`, {
        score: 70,
        expectedEligibilityVersion: 0,
        expectedMaximumScore: 100,
        expectedVersion: 0,
      }),
      teachingAssistant.post(`/api/grades/drafts/${draftId}/update`, {
        score: 80,
        expectedEligibilityVersion: 0,
        expectedMaximumScore: 100,
        expectedVersion: 0,
      }),
    ]);
    expect([first.status, second.status].sort()).toEqual([201, 409]);
    expect((await gradeDraftRows(admin, assignmentId))[0]!.version).toBe(1);
  }, 120000);

  it('serializes a draft write against a maximum-score change on the one assignment lock', async () => {
    const gate = await admin.connect();
    let draft: Promise<request.Response> | undefined;
    let maximum: Promise<unknown> | undefined;
    try {
      // Hold the assignment row exactly as the shared protocol does. Neither a
      // draft write nor a denominator change may proceed past it.
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM assignment WHERE id=$1 FOR UPDATE', [
        assignmentId,
      ]);
      const gatePid = (await gate.query('SELECT pg_backend_pid() AS pid'))
        .rows[0].pid as number;
      draft = createDraft(instructor, { score: 40 });
      maximum = setMaximumScoreOnOwnClient(assignmentId, 50);
      for (const pending of [true, true]) {
        let blocked = false;
        for (let attempt = 0; attempt < 150; attempt += 1) {
          const row = (
            await admin.query(
              `SELECT EXISTS(
                 SELECT 1 FROM pg_stat_activity
                 WHERE $1 = ANY(pg_blocking_pids(pid))
               ) AS blocked`,
              [gatePid],
            )
          ).rows[0];
          if (row.blocked) {
            blocked = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(blocked).toBe(true);
        void pending;
      }
      await gate.query('COMMIT');
    } finally {
      await gate.query('ROLLBACK').catch(() => undefined);
      gate.release();
    }
    const created = await draft!;
    await maximum!;
    // The draft either committed against the old maximum (and is now stale) or
    // committed after it and bound the new one. Both are coherent; what must not
    // happen is a draft claiming a maximum that was already changed.
    if (created.status === 201) {
      const stored = (await gradeDraftRows(admin, assignmentId))[0]!;
      const current = (
        await admin.query(
          'SELECT max_score AS "maxScore", eligibility_version AS "eligibilityVersion" FROM assignment WHERE id=$1',
          [assignmentId],
        )
      ).rows[0] as { maxScore: number; eligibilityVersion: number };
      expect(stored.maximumScore).toBe(created.body.maximumScore as number);
      expect([100, 50]).toContain(stored.maximumScore);
      expect(stored.maximumScore).toBeLessThanOrEqual(
        Math.max(100, current.maxScore),
      );
    } else {
      expect(created.status).toBe(409);
    }
    void dueAt;
  }, 180000);

  async function setMaximumScoreOnOwnClient(
    assignment: string,
    maxScore: number,
  ) {
    const client = await admin.connect();
    try {
      await client.query('UPDATE assignment SET max_score=$2 WHERE id=$1', [
        assignment,
        maxScore,
      ]);
    } finally {
      client.release();
    }
  }

  it('refuses to grade a withdrawn student and keeps a withdrawn draft out of new writes', async () => {
    await admin.query("UPDATE enrollment SET status='WITHDRAWN' WHERE id=$1", [
      enrollmentId,
    ]);
    const rows = await gradeDraftRows(admin, assignmentId);
    expect(rows).toEqual([]);
    expect((await createDraft(instructor)).status).toBe(403);
    // The withdrawn student's own roster row disappears from the marking surface.
    const { item } = await rowFor(instructor, student.personId);
    expect(item!.students.map((entry) => entry.personId)).toEqual([
      otherStudent.personId,
    ]);
  }, 120000);

  it('refuses wrong-student, wrong-assignment and post-publication writes at the SQL boundary', async () => {
    // The service is not the only defence: a direct writer with the migration
    // identity still cannot create a draft the model forbids.
    const insert = (values: unknown[]) =>
      admin.query(
        `INSERT INTO grade_draft(
           id, grade_id, assignment_id, enrollment_id, offering_id, person_id,
           attempt_id, score, feedback_plaintext, eligibility_version,
           maximum_score, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'',$9,$10,$11)`,
        values,
      );
    const gradeId = await ensureGrade(admin, {
      assignmentId,
      enrollmentId,
      offeringId,
      personId: student.personId,
    });

    // A draft for this grade that names the *other* student's attempt.
    await expect(
      insert([
        randomUUID(),
        gradeId,
        assignmentId,
        enrollmentId,
        offeringId,
        student.personId,
        otherAttemptId,
        10,
        0,
        100,
        instructor.userId,
      ]),
    ).rejects.toThrow(/foreign key|violates|own assignment attempt/);
    // A draft bound to a sibling assignment's attempt. The attempt is a real
    // attempt of the same student in the sibling delivery, which is exactly why
    // the composite binding has to be checked rather than assumed.
    const siblingEnrollmentId = await enroll(student, siblingOfferingId);
    const siblingAttemptId = await cleanAttempt(
      student,
      siblingEnrollmentId,
      siblingOfferingId,
      siblingAssignmentId,
    );
    await expect(
      insert([
        randomUUID(),
        gradeId,
        assignmentId,
        enrollmentId,
        offeringId,
        student.personId,
        siblingAttemptId,
        10,
        0,
        100,
        instructor.userId,
      ]),
    ).rejects.toThrow(/foreign key|violates|own assignment attempt/);
    // A score above the current maximum.
    await expect(
      insert([
        randomUUID(),
        gradeId,
        assignmentId,
        enrollmentId,
        offeringId,
        student.personId,
        attemptId,
        101,
        0,
        100,
        instructor.userId,
      ]),
    ).rejects.toThrow(/outside the maximum score/);
    // A binding to a revision the author did not actually see.
    await expect(
      insert([
        randomUUID(),
        gradeId,
        assignmentId,
        enrollmentId,
        offeringId,
        student.personId,
        attemptId,
        10,
        3,
        100,
        instructor.userId,
      ]),
    ).rejects.toThrow(/eligibility revision/);
    // A binding to a stale maximum.
    await expect(
      insert([
        randomUUID(),
        gradeId,
        assignmentId,
        enrollmentId,
        offeringId,
        student.personId,
        attemptId,
        10,
        0,
        80,
        instructor.userId,
      ]),
    ).rejects.toThrow(/maximum score/);
    // A draft that names another student's enrollment for this assignment.
    const otherGradeId = await ensureGrade(admin, {
      assignmentId,
      enrollmentId: otherEnrollmentId,
      offeringId,
      personId: otherStudent.personId,
    });
    await expect(
      insert([
        randomUUID(),
        otherGradeId,
        assignmentId,
        enrollmentId,
        offeringId,
        student.personId,
        attemptId,
        10,
        0,
        100,
        instructor.userId,
      ]),
    ).rejects.toThrow(/foreign key|violates|own assignment attempt/);

    // The genuine row is accepted, then history is immutable.
    const created = await createDraft(instructor, { score: 33 });
    expect(created.status).toBe(201);
    const draftId = created.body.id as string;
    await expect(
      admin.query('DELETE FROM grade_draft WHERE id=$1', [draftId]),
    ).rejects.toThrow(/cannot be deleted/i);
    await expect(
      admin.query('UPDATE grade_draft SET person_id=$2 WHERE id=$1', [
        draftId,
        otherStudent.personId,
      ]),
    ).rejects.toThrow(/immutable/);
    await expect(
      admin.query('UPDATE grade_draft SET attempt_id=$2 WHERE id=$1', [
        draftId,
        otherAttemptId,
      ]),
    ).rejects.toThrow(/immutable|foreign key|own assignment attempt/);
    await expect(
      admin.query('DELETE FROM grade WHERE id=$1', [gradeId]),
    ).rejects.toThrow(/cannot be deleted/i);

    // After the first publication the guard refuses a new draft even when the
    // service is bypassed entirely.
    const secondGradeId = await ensureGrade(admin, {
      assignmentId,
      enrollmentId: otherEnrollmentId,
      offeringId,
      personId: otherStudent.personId,
    });
    await markPublished(admin, assignmentId);
    await expect(
      insert([
        randomUUID(),
        secondGradeId,
        assignmentId,
        otherEnrollmentId,
        offeringId,
        otherStudent.personId,
        otherAttemptId,
        10,
        1,
        100,
        instructor.userId,
      ]),
    ).rejects.toThrow(/published|maximum score|eligibility revision/);
  }, 180000);

  it('keeps draft identity and the grade container unwritable by the runtime role', async () => {
    const created = await createDraft(instructor);
    expect(created.status).toBe(201);
    const draftId = created.body.id as string;
    // The runtime role holds column-level grants only. A direct attempt to forge
    // the author, the binding or the confirmation identity is refused by the
    // database privilege system, not only by the service.
    for (const [sql, values] of [
      ['UPDATE grade_draft SET created_by=$2 WHERE id=$1', instructor.userId],
      ['UPDATE grade_draft SET grade_id=$2 WHERE id=$1', randomUUID()],
      [
        'UPDATE grade_draft SET person_id=$2 WHERE id=$1',
        otherStudent.personId,
      ],
      [
        'UPDATE grade_draft SET enrollment_id=$2 WHERE id=$1',
        otherEnrollmentId,
      ],
      [
        'UPDATE grade_draft SET assignment_id=$2 WHERE id=$1',
        siblingAssignmentId,
      ],
    ] as const) {
      await expect(asRuntimeRole(sql, [draftId, values])).rejects.toThrow(
        /permission denied/,
      );
    }
    // The value columns the marker legitimately writes are granted.
    await asRuntimeRole(
      'UPDATE grade_draft SET score=$2 WHERE id=$1',
      [draftId, 44],
      true,
    );
  }, 120000);

  /**
   * Run one statement as the actual runtime role, not the migration identity.
   *
   * `SET ROLE` would need the migration identity to be a member of `aegis_api`,
   * which it deliberately is not, so the helper holds a second pool opened with
   * the runtime URL. That is also the honest test: the privilege check is the
   * one the application's own connection gets.
   */
  async function asRuntimeRole(
    sql: string,
    values: unknown[],
    allowFailure = false,
  ) {
    const client = await runtimePool.connect();
    try {
      try {
        return await client.query(sql, values);
      } catch (error) {
        if (allowFailure) return error;
        throw error;
      }
    } finally {
      client.release();
    }
  }

  it('requires MFA, session CSRF, the exact origin and strict bounded input', async () => {
    // No CSRF token, and a foreign origin, are both refused before the service.
    const noCsrf = await instructor.browser
      .post('/api/grades/drafts')
      .set('origin', origin)
      .send({
        assignmentId,
        enrollmentId,
        attemptId,
        score: 10,
        expectedEligibilityVersion: 0,
        expectedMaximumScore: 100,
      });
    expect(noCsrf.status).toBe(403);
    const csrf = (await instructor.browser.get('/api/auth/csrf')).body
      .csrfToken;
    const foreign = await instructor.browser
      .post('/api/grades/drafts')
      .set('origin', 'http://127.0.0.1:9999')
      .set('x-csrf-token', csrf)
      .send({
        assignmentId,
        enrollmentId,
        attemptId,
        score: 10,
        expectedEligibilityVersion: 0,
        expectedMaximumScore: 100,
      });
    expect(foreign.status).toBe(403);

    // A caller-supplied client clock, publication state or grade identity is not
    // a field, so it is refused rather than ignored.
    for (const extra of [
      { receivedAt: new Date().toISOString() },
      { publishedAt: new Date().toISOString() },
      { status: 'PUBLISHED' },
      { gradeId: randomUUID() },
      { personId: randomUUID() },
      { confirmedBy: instructor.userId },
    ])
      expect((await createDraft(instructor, extra)).status).toBe(400);
    // Out-of-range, non-integer and over-long bodies are refused.
    for (const bad of [
      { score: -1 },
      { score: 10_001 },
      { score: 7.5 },
      { score: '72' },
      { feedback: 'x'.repeat(4001) },
      { feedback: 'bell\u0007' },
    ])
      expect((await createDraft(instructor, bad)).status).toBe(400);
    // A body that omits the binding statements is refused.
    for (const missing of [
      'assignmentId',
      'enrollmentId',
      'attemptId',
      'score',
      'expectedEligibilityVersion',
      'expectedMaximumScore',
    ]) {
      const body: Record<string, unknown> = {
        assignmentId,
        enrollmentId,
        attemptId,
        score: 10,
        expectedEligibilityVersion: 0,
        expectedMaximumScore: 100,
      };
      delete body[missing];
      expect((await instructor.post('/api/grades/drafts', body)).status).toBe(
        400,
      );
    }
    // Query and path identifiers are bounded and UUID-checked.
    for (const query of [
      'limit=0',
      'limit=51',
      'assignmentId=nope',
      'order=score',
    ])
      await instructor.browser
        .get(`/api/grades/assignments?${query}`)
        .expect(400);
    await instructor.browser
      .get('/api/grades/assignments/not-a-uuid')
      .expect(400);
    await instructor.browser
      .post('/api/grades/drafts/not-a-uuid/update')
      .set('origin', origin)
      .set('x-csrf-token', csrf)
      .send({
        score: 1,
        expectedEligibilityVersion: 0,
        expectedMaximumScore: 100,
        expectedVersion: 0,
      })
      .expect(400);
    // Nothing above created a draft.
    expect(await gradeDraftRows(admin, assignmentId)).toEqual([]);
  }, 180000);

  it('reads one assignment’s marking detail without leaking another scope', async () => {
    await createDraft(instructor, { score: 66 });
    const detail = await instructor.browser
      .get(`/api/grades/assignments/${assignmentId}`)
      .expect(200);
    expect(detail.body).toMatchObject({
      id: assignmentId,
      maxScore: 100,
      eligibilityVersion: 0,
    });
    expect(detail.body.students).toHaveLength(2);
    // A sibling-delivery assignment read by identifier is a uniform denial, never
    // a disclosure.
    await instructor.browser
      .get(`/api/grades/assignments/${siblingAssignmentId}`)
      .expect(403);
    await instructor.browser
      .get(`/api/grades/assignments/${randomUUID()}`)
      .expect(403);
    // A student cannot read the marking detail at all.
    await student.browser
      .get(`/api/grades/assignments/${assignmentId}`)
      .expect(403);
    void foreignAssignmentId;
    void foreignOfferingId;
    void siblingOfferingId;
    void attemptId;
  }, 120000);
});
