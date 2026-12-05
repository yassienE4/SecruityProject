import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import request from 'supertest';
import { generateSync } from 'otplib';
import { previousTotpEpoch } from '../helpers/totp';
import { createApplication } from '../../src/create-app';
import { readEnvironment } from '../../src/environment';
import { tokenDigest } from '../../src/invitation-crypto';
import { ClamAvScanner } from '../../src/private-file-scanner';
import { scanPrivateFile } from '../../src/private-file-scan';
import {
  privateFilesGuard,
  privateFilesRoot,
  sha256Hex,
} from '../../src/private-file-store';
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
import { paddedPdf, seedPrivateFileGrant } from '../helpers/private-files';
import { resetAttemptLedger } from '../helpers/attempts';
import {
  attemptRows,
  resetSubmissions,
  seedAttempt,
  seedReceipt,
} from '../helpers/submissions';
import {
  ensureGrade,
  gradeDraftRows,
  resetGrades,
  seedGradeDraft,
  setMaximumScore,
} from '../helpers/grades';
import {
  approveConfirmedDraft,
  assignmentPublicationState,
  publicationRows,
  seedPublication,
} from '../helpers/publications';

const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';
const scannerPort = Number(process.env.AEGIS_CLAMD_PORT);

/** The instant the fixture treats as "the deadline has passed". */
const pastDue = new Date('2026-10-01T23:59:00.000Z');
const futureDue = new Date('2027-01-15T23:59:00.000Z');
const timelyReceipt = new Date('2026-09-20T10:00:00.000Z');
const laterReceipt = new Date('2026-09-25T10:00:00.000Z');

type PublishedView = {
  id: string;
  attemptId: string;
  attemptNumber: number | null;
  revision: number;
  score: number;
  feedback: string;
  maximumScore: number;
  publishedAt: string;
  description: string;
};

type Publication = {
  ready: boolean;
  blockers: string[];
  description: string;
  canPublish: boolean;
  publishedAt: string | null;
};

type StudentView = {
  personId: string;
  displayName: string;
  enrollmentId: string | null;
  effectiveDueAt: string;
  effectiveDueDisplay: string;
  deadlineSource: 'EXTENSION' | 'ASSIGNMENT';
  eligibleAttemptId: string | null;
  eligibleAttemptNumber: number | null;
  publicationHeld: boolean;
  heldBy: { id: string; attemptNumber: number; scanState: string }[];
  lateAttempts: number;
  aLaterAttemptIsNotEligible: boolean;
  publication: Publication;
  results: PublishedView[];
  attempts: { id: string; attemptNumber: number; scanState: string }[];
  draft: {
    id: string;
    attemptId: string;
    score: number;
    feedback: string;
    maximumScore: number;
    eligibilityVersion: number;
    version: number;
    confirmedAt: string | null;
    stale: boolean;
    staleReason: string | null;
    canConfirm: boolean;
  } | null;
};

type AssignmentView = {
  id: string;
  maxScore: number;
  eligibilityVersion: number;
  resultsPublished: boolean;
  resultsPublishedAt: string | null;
  students: StudentView[];
};

type Marking = {
  manageable: boolean;
  items: AssignmentView[];
};

type ResultView = {
  assignmentId: string;
  title: string;
  resultsPublished: boolean;
  resultsPublishedAt: string | null;
  result:
    | (PublishedView & {
        history: PublishedView[];
      })
    | null;
};

type Results = {
  manageable: boolean;
  items: ResultView[];
  truncated: boolean;
};

/**
 * Grade publication through HTTP, real PostgreSQL and real ClamAV.
 *
 * The promise this slice makes is narrow and testable: a result exists only as
 * an append-only revision of exactly one reviewer-confirmed draft, released after
 * that student's own effective deadline with every relevant timely scan decided,
 * under the one shared assignment row lock; the first release freezes the
 * denominator permanently; and the only reader is the enrolled student whose
 * result it is.
 */
describe('grade publication through HTTP, real PostgreSQL and real ClamAV', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let runtimePool: Pool;
  let scanner: ClamAvScanner;
  let privateRoot: string;
  let instructor: Awaited<ReturnType<typeof actor>>;
  let teachingAssistant: Awaited<ReturnType<typeof actor>>;
  let linkedInstructor: Awaited<ReturnType<typeof actor>>;
  let siblingInstructor: Awaited<ReturnType<typeof actor>>;
  let student: Awaited<ReturnType<typeof actor>>;
  let otherStudent: Awaited<ReturnType<typeof actor>>;
  let outsider: Awaited<ReturnType<typeof actor>>;
  let manager: Awaited<ReturnType<typeof actor>>;
  let foreignManager: Awaited<ReturnType<typeof actor>>;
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
    if (!scannerPort)
      throw new Error('A real ClamAV endpoint is required for this spec');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    runtimePool = new Pool({ connectionString: environment.DATABASE_URL });
    runtime = await createApplication();
    await resetAttemptLedger(admin);
    scanner = new ClamAvScanner({
      host: '127.0.0.1',
      port: scannerPort,
      maxSignatureAgeHours: 48,
      timeoutMs: 25000,
    });
    privateRoot = privateFilesRoot(privateFilesGuard());
    instructor = await actor('Synthetic publishing instructor');
    teachingAssistant = await actor('Synthetic publishing assistant');
    linkedInstructor = await actor('Synthetic linked publishing instructor');
    siblingInstructor = await actor('Synthetic sibling publishing instructor');
    student = await actor('Synthetic published student');
    otherStudent = await actor('Synthetic second published student');
    outsider = await actor('Synthetic unrelated publisher');
    manager = await actor('Synthetic head of department approver');
    foreignManager = await actor('Synthetic other-department approver');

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
        code: 'PUB-UNI',
        name: 'Synthetic University',
      }));
    [department, otherDepartment] = await twoDepartments();
    term = await seedAcademicTerm(admin, {
      code: `T-PUB-${short()}`,
      startsAt: new Date(Date.UTC(2026, 8, 5, 8, 0, 0)),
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
    // Publication needs a deadline that has actually passed: a result cannot be
    // released while the student may still submit legitimately.
    assignmentId = await seedAssignment(admin, {
      offeringId,
      createdBy: instructor.userId,
      dueAt: pastDue,
      maxScore: 100,
    });
    siblingAssignmentId = await seedAssignment(admin, {
      offeringId: siblingOfferingId,
      createdBy: instructor.userId,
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
    attemptId = await cleanAttempt(
      student,
      enrollmentId,
      offeringId,
      assignmentId,
      timelyReceipt,
    );
    otherAttemptId = await cleanAttempt(
      otherStudent,
      otherEnrollmentId,
      offeringId,
      assignmentId,
      timelyReceipt,
    );

    // Every staff member genuinely teaches, so each denial below is about scope,
    // role or the linked-person conflict rather than about absence.
    await staff(instructor, offeringId, 'instructor');
    await staff(teachingAssistant, offeringId, 'teaching_assistant');
    await staff(linkedInstructor, offeringId, 'instructor');
    // A teacher who is also taking the module: a live duty *and* an enrollment.
    await enroll(linkedInstructor, offeringId);
    await staff(siblingInstructor, siblingOfferingId, 'instructor');
    await staff(siblingInstructor, foreignOfferingId, 'instructor');
    // SRS M03-03 approvers: oversight through a delegated department scope, with
    // no teaching duty, exactly as the reviewed catalog gives it.
    for (const [acting, organization] of [
      [manager, department],
      [foreignManager, otherDepartment],
    ] as const)
      await seedPrivateFileGrant(admin, {
        userId: acting.userId,
        role: 'academic_manager',
        action: 'grade.approve',
        resourceKind: 'grade',
        scope: 'ORG_UNIT',
        offeringId,
        organizationId: organization,
      });
  }, 180000);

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
          code: `FAC-${short()}`,
          name: 'Synthetic Faculty of Publication',
        }));
      distinct.push({
        id: await seedOrgUnit(admin, {
          kind: 'DEPARTMENT',
          parentId: faculty,
          code: `DEP-${short()}`,
          name: 'Synthetic Department of Publication',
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
        code: `PUB-${short()}`,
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
   * instructor holds `grade.publish`, a teaching assistant does not.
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
    for (const action of [
      'attempt.upload',
      'attempt.read',
      'assignment.read',
      // The student's own released-result read is the reviewed `grade.read`
      // action, so a student-side denial below is about the enrollment, not a
      // missing grant.
      'grade.read',
    ])
      await seedPrivateFileGrant(admin, {
        userId: acting.userId,
        role: 'student',
        action,
        // The released-result read lives on the `grade` resource kind; the
        // submission actions stay on `attempt`. A grant on the wrong kind is
        // inert, so this is also what makes the denial tests meaningful.
        resourceKind: action === 'grade.read' ? 'grade' : 'attempt',
        offeringId: offering,
        organizationId: university,
      });
    return id;
  }

  /** One timely, clean attempt: the only shape publication may bind to. */
  async function cleanAttempt(
    acting: Awaited<ReturnType<typeof actor>>,
    enrollment: string,
    offering: string,
    assignment: string,
    receivedAt = timelyReceipt,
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

  /**
   * A timely attempt whose scan has genuinely not run yet, with real bytes on the
   * private volume so the real ClamAV handler can decide it later.
   *
   * A receipt is 128 bytes in this fixture set, so the stored artifact is a
   * 128-byte PDF-shaped buffer: the handler re-reads it, re-hashes it and only
   * then asks ClamAV, which is the lifecycle #17 owns.
   */
  async function pendingAttempt(
    acting: Awaited<ReturnType<typeof actor>>,
    enrollment: string,
    offering: string,
    assignment: string,
    receivedAt = laterReceipt,
  ) {
    const bytes = paddedPdf(128);
    const storageKey = randomUUID()
      .replaceAll('-', '')
      .padEnd(48, '0')
      .slice(0, 48);
    await writeFile(join(privateRoot, storageKey), bytes);
    const file = await seedReceipt(admin, {
      offeringId: offering,
      ownerPersonId: acting.personId,
      state: 'PENDING',
      receivedAt,
      storageKey,
      contentSha256: sha256Hex(bytes),
      marker: 'pending-publication-hold',
    });
    const attempt = await seedAttempt(admin, {
      assignmentId: assignment,
      enrollmentId: enrollment,
      offeringId: offering,
      personId: acting.personId,
      privateFileId: file,
      createdBy: acting.userId,
    });
    return { file, attempt };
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
    const email = `publication-${userId}@example.invalid`;
    const token = randomBytes(32).toString('base64url');
    await admin.query('INSERT INTO person (id, display_name) VALUES ($1, $2)', [
      personId,
      displayName,
    ]);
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

  /** One student's row on the marking surface, with the derived facts. */
  async function rowFor(
    acting: Awaited<ReturnType<typeof actor>>,
    personId: string,
    assignment = assignmentId,
  ) {
    const response = await acting.browser.get(
      `/api/grades/assignments?assignmentId=${assignment}`,
    );
    expect(response.status).toBe(200);
    const body = response.body as Marking;
    const item = body.items.find((entry) => entry.id === assignment);
    return {
      body,
      item,
      student: item?.students.find((s) => s.personId === personId),
    };
  }

  /** Save a draft for a student's selected attempt through the real route. */
  async function draft(
    acting: Awaited<ReturnType<typeof actor>>,
    options: {
      personId?: string;
      enrollment?: string;
      attempt?: string;
      score?: number;
      feedback?: string;
      assignment?: string;
    } = {},
  ) {
    const assignment = options.assignment ?? assignmentId;
    const { item, student: row } = await rowFor(
      acting,
      options.personId ?? student.personId,
      assignment,
    );
    const response = await acting.post('/api/grades/drafts', {
      assignmentId: assignment,
      enrollmentId: options.enrollment ?? row!.enrollmentId,
      attemptId: options.attempt ?? row!.eligibleAttemptId,
      score: options.score ?? 72,
      feedback:
        options.feedback ??
        'Clear method; the discussion of limitations is thin.',
      expectedEligibilityVersion: item!.eligibilityVersion,
      expectedMaximumScore: item!.maxScore,
    });
    expect(response.status).toBe(201);
    return response.body as { id: string; version: number };
  }

  /** Sign the draft off, over the exact content and binding read back. */
  async function confirm(
    acting: Awaited<ReturnType<typeof actor>>,
    draftId: string,
    personId = student.personId,
    assignment = assignmentId,
    approve = true,
  ) {
    const { item, student: row } = await rowFor(acting, personId, assignment);
    const response = await acting.post(
      `/api/grades/drafts/${draftId}/confirm`,
      {
        expectedEligibilityVersion: item!.eligibilityVersion,
        expectedMaximumScore: item!.maxScore,
        expectedVersion: row!.draft!.version,
      },
    );
    // SRS M03-03: publication now also needs an independent approval, recorded
    // here so these tests keep exercising the publication rules themselves.
    if (approve && response.status === 201)
      await approveConfirmedDraft(admin, { draftId });
    return response;
  }

  /**
   * Publish the draft named by the current server-side facts.
   *
   * The expectations are read from the caller's own marking surface when they
   * can see the row, and from persistence otherwise. That matters for the denial
   * cases: an outsider has no marking surface at all, and sending *current* facts
   * is what makes their refusal about authority rather than about a stale
   * expectation.
   */
  async function publish(
    acting: Awaited<ReturnType<typeof actor>>,
    draftId: string,
    personId = student.personId,
    expected?: {
      expectedEligibilityVersion?: number;
      expectedMaximumScore?: number;
      expectedVersion?: number;
    },
    assignment = assignmentId,
  ) {
    const visible = await rowFor(acting, personId, assignment).catch(() => ({
      item: undefined,
      student: undefined,
    }));
    const body = visible.item
      ? {
          expectedEligibilityVersion: visible.item.eligibilityVersion,
          expectedMaximumScore: visible.item.maxScore,
          expectedVersion: visible.student!.draft!.version,
        }
      : await publishBody(assignment);
    return acting.post(`/api/grades/drafts/${draftId}/publish`, {
      ...body,
      ...expected,
    });
  }

  /** The strict publication body, read from persistence rather than a reader. */
  async function publishBody(assignment = assignmentId) {
    const state = (
      await admin.query(
        'SELECT eligibility_version AS "eligibilityVersion", max_score AS "maxScore" FROM assignment WHERE id=$1',
        [assignment],
      )
    ).rows[0] as { eligibilityVersion: number; maxScore: number };
    const draft = (await gradeDraftRows(admin, assignment))[0]!;
    return {
      expectedEligibilityVersion: state.eligibilityVersion,
      expectedMaximumScore: state.maxScore,
      expectedVersion: draft.version,
    };
  }

  async function results(
    acting: Awaited<ReturnType<typeof actor>>,
    query = '',
  ): Promise<{ status: number; body: Results }> {
    const response = await acting.browser.get(`/api/grades/results${query}`);
    return { status: response.status, body: response.body as Results };
  }

  /**
   * Run one statement as the actual runtime role, not the migration identity.
   *
   * `SET ROLE` would need the migration identity to be a member of `aegis_api`,
   * which it deliberately is not, so the helper holds a second pool opened with
   * the runtime URL. That is also the honest test: the privilege check is the one
   * the application's own connection gets.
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

  it('publishes one student’s confirmed draft and shows only that student the immutable result and history', async () => {
    const created = await draft(instructor);
    expect((await confirm(instructor, created.id)).status).toBe(201);

    // Before publication the student has no result at all: no draft, no score,
    // no placeholder row.
    const before = await results(student);
    expect(before.status).toBe(200);
    expect(before.body.items).toHaveLength(1);
    expect(before.body.items[0]).toMatchObject({
      assignmentId,
      resultsPublished: false,
      resultsPublishedAt: null,
      result: null,
    });

    const published = await publish(instructor, created.id);
    expect(published.status).toBe(201);
    expect(published.body).toMatchObject({
      syntheticOnly: true,
      maximumScoreFrozenAt: 100,
    });
    expect(published.body.publication).toMatchObject({
      attemptId,
      attemptNumber: 1,
      revision: 1,
      score: 72,
      feedback: 'Clear method; the discussion of limitations is thin.',
      maximumScore: 100,
    });
    expect(published.body.publication.description).toMatch(
      /This is your published result out of 100\. It is final/,
    );
    // The marker is the instant this publication recorded, and it is already
    // visible in the same response rather than assumed.
    expect(published.body.resultsPublishedAt).toBe(
      published.body.publication.publishedAt,
    );
    expect(published.body.eligibilityVersion).toBe(1);

    // The committed row is exactly the confirmed draft, out of the frozen
    // denominator, bound to the revision the author saw.
    const rows = await publicationRows(admin, assignmentId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      assignmentId,
      enrollmentId,
      personId: student.personId,
      attemptId,
      revision: 1,
      score: 72,
      feedback: 'Clear method; the discussion of limitations is thin.',
      maximumScore: 100,
      eligibilityVersion: 0,
      publishedBy: instructor.userId,
    });
    const state = await assignmentPublicationState(admin, assignmentId);
    expect(state.resultsPublishedAt).not.toBeNull();
    expect(state.maxScore).toBe(100);

    // The student sees the released value and its history — and only theirs.
    const after = await results(student);
    expect(after.body.items[0]).toMatchObject({
      assignmentId,
      resultsPublished: true,
      result: {
        attemptId,
        revision: 1,
        score: 72,
        maximumScore: 100,
      },
    });
    expect(after.body.items[0]!.result!.history).toHaveLength(1);
    expect(after.body.items[0]!.result!.history[0]!.revision).toBe(1);

    // Releasing one student's result does not release anybody else's. The
    // second student's row names the *assignment* marker (the freeze is real) but
    // has no result and no release instant of their own.
    const second = await results(otherStudent);
    expect(second.body.items[0]).toMatchObject({
      assignmentId,
      resultsPublished: true,
      result: null,
    });
    // ...and the staff row for that student must not claim a release either: the
    // per-student publication instant is this container's, never the assignment's
    // first-publication marker.
    const { student: otherOnSurface } = await rowFor(
      instructor,
      otherStudent.personId,
    );
    expect(otherOnSurface!.publication.publishedAt).toBeNull();

    // The marker re-reads on the staff surface too, and this container is
    // already released, so a second attempt names that reason instead of a
    // generic refusal.
    const { student: marked } = await rowFor(instructor, student.personId);
    expect(marked!.results).toHaveLength(1);
    expect(marked!.results[0]!.revision).toBe(1);
    expect(marked!.publication.publishedAt).toBe(
      published.body.publication.publishedAt,
    );
    expect(marked!.publication.blockers).toContain('ALREADY_PUBLISHED');
    expect(marked!.publication.canPublish).toBe(false);
    // The route itself refuses with a conflict. The *reason* is read from the
    // staff surface above, because the HTTP error body is deliberately status-only
    // (`SafeErrorFilter`): a reason a client may act on is a `409`, not prose in an
    // error envelope that a UI would have to trust.
    const again = await publish(instructor, created.id);
    expect(again.status).toBe(409);
    expect(await publicationRows(admin, assignmentId)).toHaveLength(1);
  }, 180000);

  it('refuses publication before the effective deadline, including an extension that has not run out', async () => {
    // The assignment's own deadline has not passed: the student may still submit.
    // The row guard advances the eligibility revision by itself for a
    // deadline change, so this stays one coherent eligibility event.
    await admin.query('UPDATE assignment SET due_at=$2 WHERE id=$1', [
      assignmentId,
      futureDue,
    ]);
    const created = await draft(instructor);
    expect((await confirm(instructor, created.id)).status).toBe(201);
    const refused = await publish(instructor, created.id);
    expect(refused.status).toBe(409);
    // The reason is decided by the server and read from the staff surface, which
    // is the surface a marker acts on. The HTTP error itself is status-only.
    const { student: listed } = await rowFor(instructor, student.personId);
    expect(listed!.publication.ready).toBe(false);
    expect(listed!.publication.canPublish).toBe(false);
    expect(listed!.publication.blockers).toContain(
      'EFFECTIVE_DEADLINE_NOT_PASSED',
    );
    expect(listed!.publication.description).toMatch(
      /effective deadline has not passed/,
    );
    expect(await publicationRows(admin, assignmentId)).toEqual([]);

    // A second assignment whose own deadline has passed, but whose student holds
    // an extension into the future, is still inside a legitimate submission
    // window: the result is judged against the *effective* deadline.
    const extended = await seedAssignment(admin, {
      offeringId,
      createdBy: instructor.userId,
      dueAt: pastDue,
      maxScore: 100,
    });
    await admin.query(
      `INSERT INTO extension(
         id, assignment_id, enrollment_id, offering_id, person_id, new_due_at,
         reason, created_by, changed_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)`,
      [
        randomUUID(),
        extended,
        enrollmentId,
        offeringId,
        student.personId,
        futureDue,
        'Synthetic approved extension',
        instructor.userId,
      ],
    );
    const extendedAttempt = await cleanAttempt(
      student,
      enrollmentId,
      offeringId,
      extended,
      new Date('2026-10-02T10:00:00.000Z'),
    );
    const second = await draft(instructor, {
      assignment: extended,
      attempt: extendedAttempt,
      score: 60,
    });
    expect(
      (await confirm(instructor, second.id, student.personId, extended)).status,
    ).toBe(201);
    const explicit = await publish(
      instructor,
      second.id,
      student.personId,
      undefined,
      extended,
    );
    expect(explicit.status).toBe(409);
    const { student: deferred } = await rowFor(
      instructor,
      student.personId,
      extended,
    );
    expect(deferred!.effectiveDueAt).toBe(futureDue.toISOString());
    expect(deferred!.deadlineSource).toBe('EXTENSION');
    expect(deferred!.publication.blockers).toContain(
      'EFFECTIVE_DEADLINE_NOT_PASSED',
    );
    expect(await publicationRows(admin, extended)).toEqual([]);
    expect(await publicationRows(admin, assignmentId)).toEqual([]);
  }, 180000);

  it('holds publication while a relevant timely attempt is still scanning, and releases it only after the real verdict', async () => {
    // A second, later, *timely* attempt whose scan has not run yet. It is not
    // selectable, but it could still become the selected one, so publication must
    // wait for it rather than release the earlier mark.
    const pending = await pendingAttempt(
      student,
      enrollmentId,
      offeringId,
      assignmentId,
    );
    const created = await draft(instructor);
    expect((await confirm(instructor, created.id)).status).toBe(201);

    const { student: before } = await rowFor(instructor, student.personId);
    expect(before!.publicationHeld).toBe(true);
    expect(
      before!.attempts.find((a) => a.id === pending.attempt)!.scanState,
    ).toBe('PENDING');
    expect(before!.publication.blockers).toContain('PUBLICATION_HELD');
    expect(before!.publication.canPublish).toBe(false);
    // The route refuses for the same reason, and nothing was released.
    const refused = await publish(instructor, created.id);
    expect(refused.status).toBe(409);
    const held = (await rowFor(instructor, student.personId)).student!;
    expect(held.publication.ready).toBe(false);
    expect(held.publication.blockers).toContain('PUBLICATION_HELD');
    expect(held.publication.description).toMatch(
      /unresolved scan|pending scan is never skipped/,
    );
    expect(await publicationRows(admin, assignmentId)).toEqual([]);

    // Now decide it with the real handler and the real daemon. The verdict is a
    // selection-visible eligibility event, so it also advances the revision.
    const outcome = await scanPrivateFile(
      admin,
      privateFilesGuard(),
      scanner,
      pending.file,
    );
    expect(outcome).toMatchObject({ applied: true, state: 'CLEAN' });
    expect(await eligibilityVersion(admin, assignmentId)).toBe(1);

    // The hold is gone, but the selection moved to the newly clean attempt, so
    // the old draft is stale and is refused rather than silently rebound.
    const { item: movedItem, student: moved } = await rowFor(
      instructor,
      student.personId,
    );
    expect(moved!.publicationHeld).toBe(false);
    expect(moved!.eligibleAttemptId).toBe(pending.attempt);
    expect(moved!.draft!.stale).toBe(true);
    expect(moved!.draft!.staleReason).toBe('REVISION_CHANGED');
    const stale = await publish(instructor, created.id);
    expect(stale.status).toBe(409);
    expect(moved!.publication.blockers).toContain('STALE_ELIGIBILITY_REVISION');
    expect(moved!.publication.canPublish).toBe(false);

    // Revalidation names the newly selected attempt explicitly, then the release
    // is legitimate and binds that attempt.
    const revalidated = await instructor.post(
      `/api/grades/drafts/${created.id}/update`,
      {
        attemptId: pending.attempt,
        score: 81,
        expectedEligibilityVersion: movedItem!.eligibilityVersion,
        expectedMaximumScore: 100,
        expectedVersion: moved!.draft!.version,
      },
    );
    expect(revalidated.status).toBe(201);
    expect((await confirm(instructor, created.id)).status).toBe(201);
    const released = await publish(instructor, created.id);
    expect(released.status).toBe(201);
    // The pending attempt is this student's *next* attempt on the assignment, so
    // its number is read from persistence rather than assumed: an earlier attempt
    // in the same assignment would shift it.
    const pendingNumber = (await attemptRows(admin, assignmentId)).find(
      (row) => row.id === pending.attempt,
    )!.attemptNumber;
    expect(released.body.publication).toMatchObject({
      attemptId: pending.attempt,
      attemptNumber: pendingNumber,
      score: 81,
      revision: 1,
    });
    const rows = await publicationRows(admin, assignmentId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ attemptId: pending.attempt, score: 81 });
  }, 240000);

  it('refuses a stale draft after an eligibility revision change and never silently rebinds it', async () => {
    const created = await draft(instructor);
    expect((await confirm(instructor, created.id)).status).toBe(201);

    // A later eligibility event of the exact kind the shared protocol emits.
    const moved = await advanceEligibility(assignmentId);
    expect(moved.after).toBe(moved.before + 1);

    // The caller that sends the revision it last read is refused as stale. Both
    // shapes are one `409`: an out-of-date statement is never applied, and the
    // reason a marker acts on is the staff surface's, not error prose.
    const staleCaller = await publish(
      instructor,
      created.id,
      student.personId,
      {
        expectedEligibilityVersion: moved.before,
      },
    );
    expect(staleCaller.status).toBe(409);

    // The caller that sends the *current* revision still cannot release a draft
    // that is stored against the old one: passing current values is not the same
    // as having revalidated the draft.
    const staleDraft = await publish(instructor, created.id);
    expect(staleDraft.status).toBe(409);
    const { student: inspected } = await rowFor(instructor, student.personId);
    expect(inspected!.draft).toMatchObject({
      stale: true,
      staleReason: 'REVISION_CHANGED',
      eligibilityVersion: moved.before,
      confirmedAt: expect.any(String),
    });
    expect(inspected!.publication.blockers).toContain(
      'STALE_ELIGIBILITY_REVISION',
    );
    expect(inspected!.publication.canPublish).toBe(false);
    expect(await publicationRows(admin, assignmentId)).toEqual([]);

    // The stored draft is untouched: still bound to the revision it was authored
    // against, with its sign-off intact, and readable as history.
    const stored = await gradeDraftRows(admin, assignmentId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      attemptId,
      score: 72,
      eligibilityVersion: moved.before,
      maximumScore: 100,
    });
    expect(stored[0]!.confirmedAt).not.toBeNull();
  }, 180000);

  it('refuses publication when the maximum score changed after the draft, and freezes the denominator at first release', async () => {
    const created = await draft(instructor, { score: 72 });
    expect((await confirm(instructor, created.id)).status).toBe(201);

    // A pre-publication denominator change is itself an eligibility event, so the
    // draft is stale on both counts and cannot be released unchanged. The change
    // goes through the assignment guard, which advances the shared revision.
    await setMaximumScore(admin, assignmentId, 50);
    const refused = await publish(instructor, created.id);
    expect(refused.status).toBe(409);
    const { item, student: stale } = await rowFor(instructor, student.personId);
    expect(item!.maxScore).toBe(50);
    expect(stale!.draft).toMatchObject({
      stale: true,
      staleReason: 'REVISION_AND_MAXIMUM_CHANGED',
    });
    expect(stale!.publication.blockers).toContain('STALE_MAXIMUM_SCORE');
    // A score now outside the denominator is named separately from the staleness.
    expect(stale!.publication.blockers).toContain('SCORE_OUTSIDE_MAXIMUM');
    expect(await publicationRows(admin, assignmentId)).toEqual([]);

    // Revalidating against the new denominator and a score that fits is the only
    // route forward.
    const { student: listed } = await rowFor(instructor, student.personId);
    const revalidated = await instructor.post(
      `/api/grades/drafts/${created.id}/update`,
      {
        attemptId,
        score: 40,
        expectedEligibilityVersion: item!.eligibilityVersion,
        expectedMaximumScore: 50,
        expectedVersion: listed!.draft!.version,
      },
    );
    expect(revalidated.status).toBe(201);
    expect((await confirm(instructor, created.id)).status).toBe(201);
    const released = await publish(instructor, created.id);
    expect(released.status).toBe(201);
    expect(released.body.maximumScoreFrozenAt).toBe(50);
    expect(released.body.publication).toMatchObject({
      score: 40,
      maximumScore: 50,
    });

    // The frozen denominator is what the student sees, and it is what the row
    // records — not the denominator the draft was first authored against.
    const mine = await results(student);
    expect(mine.body.items[0]!.result).toMatchObject({
      score: 40,
      maximumScore: 50,
    });
    expect((await publicationRows(admin, assignmentId))[0]!.maximumScore).toBe(
      50,
    );
  }, 180000);

  it('serializes competing publication so exactly one revision is written and the loser sees 409', async () => {
    const created = await draft(instructor);
    expect((await confirm(instructor, created.id)).status).toBe(201);
    const { item, student: row } = await rowFor(instructor, student.personId);
    const body = {
      expectedEligibilityVersion: item!.eligibilityVersion,
      expectedMaximumScore: item!.maxScore,
      expectedVersion: row!.draft!.version,
    };

    // Two simultaneous releases of the same confirmed draft: one container may
    // acquire one revision 1, so exactly one request may win.
    const [left, right] = await Promise.all([
      instructor.post(`/api/grades/drafts/${created.id}/publish`, body),
      instructor.post(`/api/grades/drafts/${created.id}/publish`, body),
    ]);
    expect([left.status, right.status].sort()).toEqual([201, 409]);
    const loser = left.status === 409 ? left : right;
    expect(loser.status).toBe(409);
    // The loser is refused for a real reason, and the surface a marker reads
    // names it: either the container is released (ALREADY_PUBLISHED) or the
    // revision moved under it. Never a silent second row.
    const { student: after } = await rowFor(instructor, student.personId);
    expect(
      after!.publication.blockers.includes('ALREADY_PUBLISHED') ||
        after!.draft?.stale === true,
    ).toBe(true);
    const rows = await publicationRows(admin, assignmentId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.revision).toBe(1);
    // The marker moved exactly once for the whole event.
    const state = await assignmentPublicationState(admin, assignmentId);
    expect(state.resultsPublishedAt).not.toBeNull();
    expect(state.eligibilityVersion).toBe(1);
  }, 180000);

  it('serializes publication against a concurrent maximum-score change on the one assignment lock', async () => {
    const created = await draft(instructor);
    expect((await confirm(instructor, created.id)).status).toBe(201);
    const { item, student: row } = await rowFor(instructor, student.personId);
    const body = {
      expectedEligibilityVersion: item!.eligibilityVersion,
      expectedMaximumScore: item!.maxScore,
      expectedVersion: row!.draft!.version,
    };

    const gate = await admin.connect();
    let releasing: Promise<request.Response> | undefined;
    let changing: Promise<unknown> | undefined;
    try {
      // Hold the assignment row exactly as the shared protocol does. Neither a
      // publication nor a denominator change may proceed past it.
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM assignment WHERE id=$1 FOR UPDATE', [
        assignmentId,
      ]);
      const gatePid = (await gate.query('SELECT pg_backend_pid() AS pid'))
        .rows[0].pid as number;
      releasing = instructor.post(
        `/api/grades/drafts/${created.id}/publish`,
        body,
      );
      changing = setMaximumScoreOnOwnClient(assignmentId, 50);
      for (const pending of [releasing, changing]) {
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
    const released = await releasing!;
    const changeError = await changing!.then(
      () => undefined,
      (error: unknown) => error,
    );
    // Exactly one of the two wins, and the outcome is coherent either way: a
    // published result out of the frozen 100 with a refused later change, or a
    // changed denominator with a refused release. Never a result out of a
    // denominator that moved underneath it.
    const state = await assignmentPublicationState(admin, assignmentId);
    const rows = await publicationRows(admin, assignmentId);
    if (released.status === 201) {
      expect(state.resultsPublishedAt).not.toBeNull();
      expect(state.maxScore).toBe(100);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.maximumScore).toBe(100);
      expect(changeError).toBeInstanceOf(Error);
      expect(String((changeError as Error).message)).toMatch(
        /frozen after the first publication/,
      );
    } else {
      expect(released.status).toBe(409);
      expect(rows).toEqual([]);
      expect(changeError).toBeUndefined();
      expect(state.maxScore).toBe(50);
      expect(state.resultsPublishedAt).toBeNull();
    }
  }, 240000);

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

  it('freezes the maximum score and the ordinary deadline permanently once a result exists', async () => {
    // The instructor needs the assignment-authoring actions for the service-level
    // half of this test; the grade authority alone does not edit a denominator.
    for (const action of ['assignment.edit', 'assignment.maximum.change'])
      await seedPrivateFileGrant(admin, {
        userId: instructor.userId,
        role: 'instructor',
        action,
        resourceKind: 'assignment',
        offeringId,
        organizationId: university,
      });

    const created = await draft(instructor);
    expect((await confirm(instructor, created.id)).status).toBe(201);
    const published = await publish(instructor, created.id);
    expect(published.status).toBe(201);
    const version = (
      await admin.query('SELECT version FROM assignment WHERE id=$1', [
        assignmentId,
      ])
    ).rows[0].version as number;

    // The service refuses both corrections. The route answers `409` and the
    // database refusal underneath names the freeze, which is asserted directly
    // below against the same writes; the HTTP error body is status-only.
    const maximum = await instructor.post(
      `/api/assignments/${assignmentId}/update`,
      {
        maxScore: 120,
        expectedVersion: version,
      },
    );
    expect(maximum.status).toBe(409);
    const deadline = await instructor.post(
      `/api/assignments/${assignmentId}/update`,
      {
        dueAt: new Date('2027-03-01T23:59:00.000Z').toISOString(),
        expectedVersion: version,
      },
    );
    expect(deadline.status).toBe(409);

    // ...and the database refuses the same writes for a direct SQL writer, so the
    // service is not the only defence.
    await expect(
      admin.query('UPDATE assignment SET max_score=120 WHERE id=$1', [
        assignmentId,
      ]),
    ).rejects.toThrow(/frozen after the first publication/);
    await expect(
      admin.query(
        "UPDATE assignment SET due_at=due_at + interval '30 days' WHERE id=$1",
        [assignmentId],
      ),
    ).rejects.toThrow(/cannot be reinterpreted/);
    // The marker itself is append-only: it cannot be cleared to unlock the
    // frozen fields again.
    await expect(
      admin.query(
        'UPDATE assignment SET results_published_at=NULL WHERE id=$1',
        [assignmentId],
      ),
    ).rejects.toThrow(/immutable/);
    // An extension could otherwise move a deadline after the fact, so it is
    // refused by the database as well as by the service.
    await expect(
      admin.query(
        `INSERT INTO extension(
           id, assignment_id, enrollment_id, offering_id, person_id, new_due_at,
           reason, created_by, changed_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)`,
        [
          randomUUID(),
          assignmentId,
          enrollmentId,
          offeringId,
          student.personId,
          new Date('2027-02-01T23:59:00.000Z'),
          'Synthetic late extension',
          instructor.userId,
        ],
      ),
    ).rejects.toThrow(/cannot be recorded after the first publication/);
    // And no new attempt may arrive that would reinterpret the result.
    await expect(
      (async () => {
        const file = await seedReceipt(admin, {
          offeringId,
          ownerPersonId: student.personId,
          state: 'CLEAN',
          receivedAt: laterReceipt,
        });
        return seedAttempt(admin, {
          assignmentId,
          enrollmentId,
          offeringId,
          personId: student.personId,
          privateFileId: file,
          createdBy: student.userId,
        });
      })(),
    ).rejects.toThrow(/cannot be accepted after the first publication/);

    // Every refusal above left the released value exactly as it was.
    const mine = await results(student);
    expect(mine.body.items[0]!.result).toMatchObject({
      score: 72,
      maximumScore: 100,
      revision: 1,
    });
    expect(
      (await publicationRows(admin, assignmentId)).map((row) => row.score),
    ).toEqual([72]);
    const state = await assignmentPublicationState(admin, assignmentId);
    expect(state.maxScore).toBe(100);
    expect(new Date(state.dueAt).getTime()).toBe(pastDue.getTime());
  }, 240000);

  it('denies a TA, a self-marking teacher, a revoked teacher, a cross-scope teacher and every student read of another result', async () => {
    const created = await draft(instructor);
    expect((await confirm(instructor, created.id)).status).toBe(201);

    // A teaching assistant holds drafting and not publishing: the reviewed
    // catalog, not the grant row, decides.
    const assistant = await publish(teachingAssistant, created.id);
    expect(assistant.status).toBe(403);
    // A teacher who is also enrolled here cannot release a mark for a delivery
    // they are assessed in, even holding `grade.publish`.
    const linked = await publish(linkedInstructor, created.id);
    expect(linked.status).toBe(403);
    // A teacher of another delivery is the same uniform denial.
    const sibling = await publish(siblingInstructor, created.id);
    expect(sibling.status).toBe(403);
    // An unrelated account holds no publishing authority at all.
    const unrelated = await publish(outsider, created.id);
    expect(unrelated.status).toBe(403);
    expect(await publicationRows(admin, assignmentId)).toEqual([]);

    // A revoked teaching duty denies the very next request without any session
    // change: the duty is planted already ended, which is the shape the
    // membership guard produces, and the draft stays unreleased. The body names
    // the current draft state, so the refusal is about the ended duty rather than
    // about a stale expectation.
    const revokedInstructor = await actor(
      'Synthetic revoked publishing teacher',
    );
    for (const action of ['grade.read', 'grade.draft', 'grade.publish'])
      await seedPrivateFileGrant(admin, {
        userId: revokedInstructor.userId,
        role: 'instructor',
        action,
        resourceKind: 'grade',
        offeringId,
        organizationId: university,
      });
    await seedTeachingDuty(admin, {
      userId: revokedInstructor.userId,
      personId: revokedInstructor.personId,
      offeringId,
      duty: 'INSTRUCTOR',
      changedBy: instructor.userId,
      revokedAt: new Date(Date.now() - 60_000),
    });
    const revoked = await revokedInstructor.post(
      `/api/grades/drafts/${created.id}/publish`,
      await publishBody(),
    );
    expect(revoked.status).toBe(403);
    expect(await publicationRows(admin, assignmentId)).toEqual([]);

    // The genuine instructor still holds their duty, so the release below is
    // about the released state and not about a missing result.
    expect((await publish(instructor, created.id)).status).toBe(201);

    // A student cannot use the marking surface at all, in either shape.
    expect((await student.browser.get('/api/grades/assignments')).status).toBe(
      200,
    );
    expect(
      (await student.browser.get(`/api/grades/assignments/${assignmentId}`))
        .status,
    ).toBe(403);
    // ...and the released-result read is scoped to the caller's own person: the
    // graded student sees exactly their own row, and the other enrolled student
    // sees the assignment marked published with no result of their own.
    const mine = await results(student);
    expect(mine.body.items[0]).toMatchObject({
      assignmentId,
      resultsPublished: true,
      result: { score: 72, revision: 1 },
    });
    const theirs = await results(otherStudent);
    expect(theirs.body.items[0]).toMatchObject({
      assignmentId,
      resultsPublished: true,
      result: null,
    });
    // A student enrolled in both deliveries sees each of them, and only their
    // own value in each.
    await enroll(student, siblingOfferingId);
    const both = await results(student);
    expect(both.body.items.map((item) => item.assignmentId).sort()).toEqual(
      [assignmentId, siblingAssignmentId].sort(),
    );
    expect(
      both.body.items.find((item) => item.assignmentId === siblingAssignmentId)!
        .result,
    ).toBeNull();

    // A guessed assignment identifier is not an existence oracle: it is simply
    // absent from the caller's own bounded list.
    const guessed = await results(student, `?assignmentId=${randomUUID()}`);
    expect(guessed.status).toBe(200);
    expect(guessed.body.items).toEqual([]);

    // Withdrawing the enrollment withdraws the result read on the next request;
    // history retention does not itself authorize continued access.
    await admin.query("UPDATE enrollment SET status='WITHDRAWN' WHERE id=$1", [
      enrollmentId,
    ]);
    const withdrawn = await results(student);
    expect(withdrawn.status).toBe(200);
    expect(
      withdrawn.body.items.some((item) => item.assignmentId === assignmentId),
    ).toBe(false);
    // The released revision is *history*, not access: it still exists in the
    // table, while the withdrawn student's roster row leaves the marking surface.
    expect(await publicationRows(admin, assignmentId)).toHaveLength(1);
    const { student: marked } = await rowFor(instructor, student.personId);
    expect(marked).toBeUndefined();
    void foreignAssignmentId;
    void foreignOfferingId;
  }, 240000);

  it('refuses every invalid published row at the SQL boundary', async () => {
    const created = await draft(instructor, { score: 64 });
    expect((await confirm(instructor, created.id)).status).toBe(201);
    // The published row must equal the *stored* draft exactly, feedback included,
    // so every negative case below starts from the one shape the guard accepts and
    // changes exactly one thing.
    const stored = (await gradeDraftRows(admin, assignmentId))[0]!;
    const gradeId = await ensureGrade(admin, {
      assignmentId,
      enrollmentId,
      offeringId,
      personId: student.personId,
    });
    const exact = {
      gradeId,
      assignmentId,
      enrollmentId,
      personId: student.personId,
      offeringId,
      attemptId,
      publishedBy: instructor.userId,
      score: stored.score,
      // The guard compares stored bytes, and the stored feedback is an
      // AES-GCM envelope (SRS M07-02), so the exact row copies the envelope.
      feedback: (
        await admin.query(
          'SELECT feedback_plaintext AS feedback FROM grade_draft WHERE id=$1',
          [stored.id],
        )
      ).rows[0].feedback as string,
      maximumScore: 100,
      eligibilityVersion: stored.eligibilityVersion,
    };

    // The marker must exist before the value it freezes: a result published
    // against an unfrozen assignment is refused.
    await expect(seedPublication(admin, exact)).rejects.toThrow(
      /first-publication marker/,
    );
    // Nothing was written by the refusal.
    expect(await publicationRows(admin, assignmentId)).toEqual([]);

    await markPublished(admin, assignmentId);

    // A container with no draft has nothing to release, so even a direct writer
    // cannot invent a result for it.
    await expect(
      seedPublication(admin, {
        ...exact,
        gradeId: await ensureGrade(admin, {
          assignmentId,
          enrollmentId: otherEnrollmentId,
          offeringId,
          personId: otherStudent.personId,
        }),
        enrollmentId: otherEnrollmentId,
        personId: otherStudent.personId,
      }),
    ).rejects.toThrow(/requires a grade draft/);

    // The published value is exactly the confirmed draft: an invented score is
    // not "close enough".
    await expect(
      seedPublication(admin, { ...exact, score: 99 }),
    ).rejects.toThrow(/exactly its confirmed grade draft/);
    // Neither is a silently different attempt, which the database compares rather
    // than trusting the service to have re-selected correctly.
    await expect(
      seedPublication(admin, { ...exact, attemptId: otherAttemptId }),
    ).rejects.toThrow(/exactly its confirmed grade draft/);
    // Nor rewritten feedback: the student reads what the reviewer signed.
    await expect(
      seedPublication(admin, { ...exact, feedback: 'A different comment' }),
    ).rejects.toThrow(/exactly its confirmed grade draft/);
    // A re-scaled denominator is refused rather than recorded.
    await expect(
      seedPublication(admin, { ...exact, maximumScore: 80 }),
    ).rejects.toThrow(/frozen maximum score/);
    // A revision that skips its predecessor is refused.
    await expect(
      seedPublication(admin, { ...exact, revision: 2 }),
    ).rejects.toThrow(/numbered in order/);
    // A revision from the future is not a statement a publication may make.
    await expect(
      seedPublication(admin, { ...exact, eligibilityVersion: 99 }),
    ).rejects.toThrow(/future eligibility revision/);

    // The genuine row is accepted exactly once.
    const publishedId = await seedPublication(admin, exact);
    expect(publishedId).toBeTruthy();
    expect(await publicationRows(admin, assignmentId)).toHaveLength(1);

    // A second revision is an approved amendment (#20), never a silent regrade.
    await expect(
      seedPublication(admin, { ...exact, revision: 2 }),
    ).rejects.toThrow(/approved amendment flow/);
    // History is immutable in place, for the migration identity...
    await expect(
      admin.query('UPDATE grade_publication SET score=100 WHERE id=$1', [
        publishedId,
      ]),
    ).rejects.toThrow(/immutable/);
    await expect(
      admin.query('DELETE FROM grade_publication WHERE id=$1', [publishedId]),
    ).rejects.toThrow(/immutable/);
    // ...and the runtime role holds no UPDATE or DELETE grant at all, so the same
    // rewrite is refused by the privilege system before any trigger runs.
    for (const statement of [
      'UPDATE grade_publication SET score=100 WHERE id=$1',
      'DELETE FROM grade_publication WHERE id=$1',
    ])
      await expect(asRuntimeRole(statement, [publishedId])).rejects.toThrow(
        /permission denied/,
      );

    // The relational half is proven independently of the trigger: with the row
    // trigger off, the composite keys still refuse a wrong student, a wrong
    // attempt and a mismatched offering. Disabling the trigger is the only way to
    // reach the constraint, because a BEFORE INSERT trigger always fires first.
    await admin.query('TRUNCATE grade_publication');
    await admin.query(
      'ALTER TABLE grade_publication DISABLE TRIGGER grade_publication_guard',
    );
    try {
      await expect(
        seedPublication(admin, {
          ...exact,
          personId: otherStudent.personId,
          enrollmentId: otherEnrollmentId,
        }),
      ).rejects.toThrow(/foreign key|violates/);
      await expect(
        seedPublication(admin, { ...exact, attemptId: otherAttemptId }),
      ).rejects.toThrow(/foreign key|violates/);
      await expect(
        seedPublication(admin, { ...exact, offeringId: siblingOfferingId }),
      ).rejects.toThrow(/foreign key|violates/);
      // With the trigger off, one row of each bad shape is enough: the guard's own
      // refusals above are what a caller actually meets, and the keys are the
      // second line that a future trigger bug cannot get past.
      expect(await publicationRows(admin, assignmentId)).toEqual([]);
    } finally {
      await admin.query(
        'ALTER TABLE grade_publication ENABLE TRIGGER grade_publication_guard',
      );
    }

    // A draft that was never signed off cannot be released, even by a direct
    // writer. It is tested on a second assignment because a publication closes
    // ordinary grading: the draft cannot be un-confirmed once a result exists.
    const siblingEnrollment = await enroll(student, siblingOfferingId);
    const siblingAttempt = await cleanAttempt(
      student,
      siblingEnrollment,
      siblingOfferingId,
      siblingAssignmentId,
    );
    const unconfirmed = await seedGradeDraft(admin, {
      assignmentId: siblingAssignmentId,
      enrollmentId: siblingEnrollment,
      offeringId: siblingOfferingId,
      personId: student.personId,
      attemptId: siblingAttempt,
      createdBy: instructor.userId,
      score: 10,
      feedback: 'Authored but never signed off.',
    });
    await markPublished(admin, siblingAssignmentId);
    await expect(
      seedPublication(admin, {
        gradeId: unconfirmed.gradeId,
        assignmentId: siblingAssignmentId,
        enrollmentId: siblingEnrollment,
        personId: student.personId,
        offeringId: siblingOfferingId,
        attemptId: siblingAttempt,
        publishedBy: instructor.userId,
        score: 10,
        feedback: 'Authored but never signed off.',
        maximumScore: 100,
        eligibilityVersion: 0,
      }),
    ).rejects.toThrow(/reviewer-confirmed grade draft/);
    expect(await publicationRows(admin, siblingAssignmentId)).toEqual([]);
  }, 240000);

  it('rolls publication back when the mandatory audit write fails, leaving student visibility unchanged', async () => {
    const created = await draft(instructor);
    expect((await confirm(instructor, created.id)).status).toBe(201);

    await admin.query('REVOKE INSERT ON audit_event FROM aegis_api');
    try {
      const failed = await publish(instructor, created.id);
      expect(failed.status).toBe(500);
    } finally {
      await admin.query('GRANT INSERT ON audit_event TO aegis_api');
    }
    // The revision, the marker and the audit row are one transaction: a failed
    // audit leaves no half-published result behind.
    expect(await publicationRows(admin, assignmentId)).toEqual([]);
    const state = await assignmentPublicationState(admin, assignmentId);
    expect(state.resultsPublishedAt).toBeNull();
    expect(state.eligibilityVersion).toBe(0);
    const hidden = await results(student);
    expect(hidden.body.items[0]).toMatchObject({
      resultsPublished: false,
      result: null,
    });

    // The same call succeeds once the audit can be written, and only then does
    // the student's view change.
    expect((await publish(instructor, created.id)).status).toBe(201);
    const visible = await results(student);
    expect(visible.body.items[0]!.result).toMatchObject({
      score: 72,
      revision: 1,
    });
    expect(await publicationRows(admin, assignmentId)).toHaveLength(1);
  }, 180000);

  it('requires MFA, session CSRF, the exact origin and strict bounded input on publication and results', async () => {
    const created = await draft(instructor);
    expect((await confirm(instructor, created.id)).status).toBe(201);
    const body = await publishBody();

    // A missing CSRF token and a foreign origin are both refused before the
    // service, and neither publishes anything.
    const noCsrf = await instructor.browser
      .post(`/api/grades/drafts/${created.id}/publish`)
      .set('origin', origin)
      .send(body);
    expect(noCsrf.status).toBe(403);
    const csrf = (await instructor.browser.get('/api/auth/csrf')).body
      .csrfToken;
    const foreign = await instructor.browser
      .post(`/api/grades/drafts/${created.id}/publish`)
      .set('origin', 'http://127.0.0.1:9999')
      .set('x-csrf-token', csrf)
      .send(body);
    expect(foreign.status).toBe(403);

    // A caller-supplied published value, instant or identity is not a field, so
    // it is refused rather than ignored.
    for (const extra of [
      { score: 100 },
      { feedback: 'invented' },
      { publishedAt: new Date().toISOString() },
      { personId: randomUUID() },
      { attemptId: otherAttemptId },
      { revision: 2 },
      { resultsPublishedAt: new Date().toISOString() },
    ])
      expect(
        (
          await instructor.post(`/api/grades/drafts/${created.id}/publish`, {
            ...body,
            ...extra,
          })
        ).status,
      ).toBe(400);
    // A body that omits any of the three statements is refused.
    for (const missing of [
      'expectedEligibilityVersion',
      'expectedMaximumScore',
      'expectedVersion',
    ]) {
      const partial: Record<string, unknown> = { ...body };
      delete partial[missing];
      expect(
        (
          await instructor.post(
            `/api/grades/drafts/${created.id}/publish`,
            partial,
          )
        ).status,
      ).toBe(400);
    }
    // Out-of-range and non-integer expectations are refused.
    for (const bad of [
      { expectedMaximumScore: 0 },
      { expectedMaximumScore: 10_001 },
      { expectedVersion: -1 },
      { expectedVersion: 1.5 },
      { expectedEligibilityVersion: -1 },
    ])
      expect(
        (
          await instructor.post(`/api/grades/drafts/${created.id}/publish`, {
            ...body,
            ...bad,
          })
        ).status,
      ).toBe(400);
    // Path identifiers are UUID-checked.
    await instructor.browser
      .post('/api/grades/drafts/not-a-uuid/publish')
      .set('origin', origin)
      .set('x-csrf-token', csrf)
      .send(body)
      .expect(400);
    // The result read has its own bounded query shape.
    for (const query of [
      'limit=0',
      'limit=51',
      'assignmentId=nope',
      'order=score',
    ])
      await student.browser.get(`/api/grades/results?${query}`).expect(400);
    // An unauthenticated caller never reaches either route: the session/MFA
    // boundary refuses before a controller runs, and the CSRF boundary refuses
    // the write even earlier.
    const anonymous = request(runtime.application.getHttpServer());
    await anonymous.get('/api/grades/results').expect(403);
    await anonymous
      .post(`/api/grades/drafts/${created.id}/publish`)
      .set('origin', origin)
      .send(body)
      .expect(403);
    // None of the refusals above released anything.
    expect(await publicationRows(admin, assignmentId)).toEqual([]);
  }, 240000);
  describe('independent grade approval before publication (SRS M03-03)', () => {
    async function approvals(acting: Awaited<ReturnType<typeof actor>>) {
      return acting.browser.get('/api/grades/approvals');
    }
    async function approve(
      acting: Awaited<ReturnType<typeof actor>>,
      draftId: string,
      expectedVersion?: number,
    ) {
      const version =
        expectedVersion ??
        (
          await admin.query('SELECT version FROM grade_draft WHERE id=$1', [
            draftId,
          ])
        ).rows[0].version;
      return acting.post(`/api/grades/drafts/${draftId}/approve`, {
        expectedVersion: version,
      });
    }
    async function approvalState(draftId: string) {
      return (
        await admin.query(
          'SELECT approved_by AS "approvedBy", approved_at AS "approvedAt", version FROM grade_draft WHERE id=$1',
          [draftId],
        )
      ).rows[0] as {
        approvedBy: string | null;
        approvedAt: Date | null;
        version: number;
      };
    }
    async function audited(actorId: string, action: string) {
      return (
        await admin.query(
          'SELECT outcome FROM audit_event WHERE actor_id=$1 AND action=$2',
          [actorId, action],
        )
      ).rows.map((row: { outcome: string }) => row.outcome);
    }

    it('refuses publication until a department approver approves, then releases exactly that mark', async () => {
      const created = await draft(instructor, { score: 64 });
      expect(
        (
          await confirm(
            instructor,
            created.id,
            student.personId,
            assignmentId,
            false,
          )
        ).status,
      ).toBe(201);

      const blocked = await publish(instructor, created.id);
      expect(blocked.status).toBe(409);
      const view = await rowFor(instructor, student.personId);
      expect(view.student!.publication.blockers).toEqual([
        'DRAFT_NOT_APPROVED',
      ]);

      const queue = await approvals(manager);
      expect(queue.status).toBe(200);
      const entry = queue.body.items.find(
        (item: { draftId: string }) => item.draftId === created.id,
      );
      expect(entry).toMatchObject({
        score: 64,
        maximumScore: 100,
        canApprove: true,
        blocker: null,
      });

      const approved = await approve(manager, created.id, entry.version);
      expect(approved.status).toBe(201);
      const state = await approvalState(created.id);
      expect(state.approvedBy).toBe(manager.userId);
      expect(await audited(manager.userId, 'grade.draft.approved')).toEqual([
        'success',
      ]);
      // An approved draft leaves the queue.
      expect(
        (await approvals(manager)).body.items.some(
          (item: { draftId: string }) => item.draftId === created.id,
        ),
      ).toBe(false);

      const released = await publish(instructor, created.id);
      expect(released.status).toBe(201);
      expect(released.body.publication.score).toBe(64);
      const mine = await results(student);
      expect(mine.body.items[0]!.result!.score).toBe(64);
    });

    it('refuses the confirmer, the marker, the student, a TA and an out-of-scope manager', async () => {
      // The confirming instructor also holds the approval action in the same
      // department: holding it is not independence.
      await seedPrivateFileGrant(admin, {
        userId: instructor.userId,
        role: 'academic_manager',
        action: 'grade.approve',
        resourceKind: 'grade',
        scope: 'ORG_UNIT',
        offeringId,
        organizationId: department,
      });
      const created = await draft(instructor);
      expect(
        (
          await confirm(
            instructor,
            created.id,
            student.personId,
            assignmentId,
            false,
          )
        ).status,
      ).toBe(201);

      const own = (await approvals(instructor)).body.items.find(
        (item: { draftId: string }) => item.draftId === created.id,
      );
      expect(own).toMatchObject({ canApprove: false });
      expect(own.blocker).toMatch(/someone else must approve/);
      expect((await approve(instructor, created.id)).status).toBe(403);
      expect(
        await audited(instructor.userId, 'grade.approve.conflict'),
      ).toEqual(['denied']);

      for (const refused of [
        teachingAssistant,
        student,
        outsider,
        foreignManager,
      ]) {
        expect((await approve(refused, created.id)).status).toBe(403);
        const listed = await approvals(refused);
        expect(
          (listed.body.items ?? []).some(
            (item: { draftId: string }) => item.draftId === created.id,
          ),
        ).toBe(false);
      }
      expect((await approvalState(created.id)).approvedAt).toBeNull();
    });

    it('withdraws an approval when the mark changes and refuses a stale approval', async () => {
      const created = await draft(instructor, { score: 70 });
      await confirm(
        instructor,
        created.id,
        student.personId,
        assignmentId,
        false,
      );
      const before = await approvalState(created.id);
      // An approval of a version the approver did not see is a conflict.
      expect(
        (await approve(manager, created.id, before.version + 5)).status,
      ).toBe(409);
      expect((await approve(manager, created.id)).status).toBe(201);
      expect((await approvalState(created.id)).approvedAt).not.toBeNull();

      const { item, student: row } = await rowFor(instructor, student.personId);
      const changed = await instructor.post(
        `/api/grades/drafts/${created.id}/update`,
        {
          score: 90,
          expectedEligibilityVersion: item!.eligibilityVersion,
          expectedMaximumScore: item!.maxScore,
          expectedVersion: row!.draft!.version,
        },
      );
      expect(changed.status).toBe(201);
      const after = await approvalState(created.id);
      expect(after.approvedAt).toBeNull();
      expect(after.approvedBy).toBeNull();
      expect((await publish(instructor, created.id)).status).toBe(409);
    });

    it('enforces confirmation and independence in the database itself', async () => {
      const created = await draft(instructor);
      // Unconfirmed: even the migration identity cannot record an approval.
      await expect(
        admin.query(
          'UPDATE grade_draft SET approved_by=$2, approved_at=clock_timestamp() WHERE id=$1',
          [created.id, manager.userId],
        ),
      ).rejects.toThrow(/confirmed before it is approved/);
      await confirm(
        instructor,
        created.id,
        student.personId,
        assignmentId,
        false,
      );
      // The confirmer approving their own confirmation is refused by person.
      await expect(
        admin.query(
          'UPDATE grade_draft SET approved_by=$2, approved_at=clock_timestamp() WHERE id=$1',
          [created.id, instructor.userId],
        ),
      ).rejects.toThrow(
        /independent of the student, the marker and the confirmer/,
      );
      // An approval cannot ride along with a content change.
      await expect(
        admin.query(
          'UPDATE grade_draft SET approved_by=$2, approved_at=clock_timestamp(), score=score+1 WHERE id=$1',
          [created.id, manager.userId],
        ),
      ).rejects.toThrow(/cannot change the draft it approves/);
      // A direct revision-1 insert without approval is refused.
      await expect(
        admin.query(
          `INSERT INTO grade_publication(
             id, grade_id, assignment_id, enrollment_id, person_id, offering_id,
             attempt_id, revision, score, feedback_plaintext, maximum_score,
             eligibility_version, published_by
           ) SELECT gen_random_uuid(), grade_id, assignment_id, enrollment_id,
               person_id, offering_id, attempt_id, 1, score, feedback_plaintext,
               maximum_score, eligibility_version, $2
             FROM grade_draft WHERE id=$1`,
          [created.id, instructor.userId],
        ),
      ).rejects.toThrow(/independently approved|first-publication marker/);
    });
  });
  describe('field encryption, transcript, data export and dashboard (SRS M07-02, M04-01, M07-04, M10-02)', () => {
    const secretFeedback =
      'Synthetic sealed feedback: the methodology section is strong.';

    async function stored(
      table: 'grade_draft' | 'grade_publication',
      id: string,
    ) {
      return (
        await admin.query(
          `SELECT feedback_plaintext AS feedback FROM ${table} WHERE ${
            table === 'grade_draft' ? 'id' : 'grade_id'
          }=$1`,
          [id],
        )
      ).rows[0]?.feedback as string;
    }

    async function releasedDraft(score = 81) {
      const created = await draft(instructor, {
        score,
        feedback: secretFeedback,
      });
      expect((await confirm(instructor, created.id)).status).toBe(201);
      expect((await publish(instructor, created.id)).status).toBe(201);
      return created;
    }

    it('stores feedback only as an AES-GCM envelope and copies it byte for byte on publication', async () => {
      const created = await draft(instructor, { feedback: secretFeedback });
      const sealed = await stored('grade_draft', created.id);
      // SRS M07-05: under the student's own data key, named by the envelope.
      expect(sealed).toMatch(/^aegis-rec:v2:[0-9a-f-]{36}:[A-Za-z0-9+/=]+$/);
      const keyOwner = await admin.query(
        'SELECT person_id FROM subject_key WHERE id=$1',
        [sealed.slice('aegis-rec:v2:'.length, 'aegis-rec:v2:'.length + 36)],
      );
      expect(keyOwner.rows).toEqual([{ person_id: student.personId }]);
      expect(sealed).not.toContain('methodology');
      // The marking surface still reads the plain text it was given.
      const view = await rowFor(instructor, student.personId);
      expect(view.student!.draft!.feedback).toBe(secretFeedback);

      expect((await confirm(instructor, created.id)).status).toBe(201);
      expect((await publish(instructor, created.id)).status).toBe(201);
      const gradeId = (
        await admin.query('SELECT grade_id FROM grade_draft WHERE id=$1', [
          created.id,
        ])
      ).rows[0].grade_id as string;
      expect(await stored('grade_publication', gradeId)).toBe(
        await stored('grade_draft', created.id),
      );
      const mine = await results(student);
      expect(mine.body.items[0]!.result!.feedback).toBe(secretFeedback);
    });

    it('lets a student download only their own latest published results as PDF and CSV', async () => {
      await releasedDraft(81);
      const pdf = await student.browser
        .get('/api/grades/transcript?format=pdf')
        .buffer(true)
        .parse((response, done) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => done(null, Buffer.concat(chunks)));
        });
      expect(pdf.status).toBe(200);
      expect(pdf.headers['content-type']).toBe('application/pdf');
      expect(pdf.headers['content-disposition']).toBe(
        'attachment; filename="aegis-transcript.pdf"',
      );
      expect(pdf.headers['x-content-type-options']).toBe('nosniff');
      const bytes = pdf.body as Buffer;
      expect(bytes.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
      expect(bytes.toString('latin1')).toContain('81 / 100');
      expect(bytes.toString('latin1')).toMatch(/%%EOF\n$/);

      // SRS M04-02: the PDF names its issue id, the exact bytes verify
      // anonymously, and one changed byte or an unknown digest does not.
      const issueId = /Verification ID: ([0-9a-f-]{36})/.exec(
        bytes.toString('latin1'),
      )?.[1];
      expect(issueId).toBeDefined();
      const anonymous = request.agent(runtime.application.getHttpServer());
      const verify = async (digest: string) => {
        const csrf = (await anonymous.get('/api/auth/csrf')).body.csrfToken;
        return anonymous
          .post('/api/transcripts/verify')
          .set('origin', origin)
          .set('x-csrf-token', csrf)
          .send({ digest });
      };
      const digest = createHash('sha256').update(bytes).digest('hex');
      const verified = await verify(digest);
      expect(verified.status).toBe(201);
      expect(verified.body).toMatchObject({
        valid: true,
        issueId,
        keyVersion: 1,
        algorithm: 'Ed25519',
        resultCount: 1,
      });
      expect(JSON.stringify(verified.body)).not.toContain(student.email);
      const edited = Buffer.from(bytes);
      edited.writeUInt8(edited.readUInt8(200) ^ 1, 200);
      expect(
        (await verify(createHash('sha256').update(edited).digest('hex'))).body,
      ).toEqual({ valid: false });
      expect((await verify('not-a-digest')).status).toBe(400);
      const keys = await anonymous.get('/api/transcripts/verification-keys');
      expect(keys.status).toBe(200);
      expect(keys.body.keys[0]).toMatchObject({
        algorithm: 'Ed25519',
        version: 1,
      });
      const issued = await admin.query(
        'SELECT person_id, result_count FROM transcript_issue WHERE id=$1',
        [issueId],
      );
      expect(issued.rows).toEqual([
        { person_id: student.personId, result_count: 1 },
      ]);
      // Issued signatures are append-only, even for the table owner's grants.
      await expect(
        admin.query(
          'UPDATE transcript_issue SET result_count = 0 WHERE id=$1',
          [issueId],
        ),
      ).rejects.toThrow(/append-only/);

      const csv = await student.browser.get(
        '/api/grades/transcript?format=csv',
      );
      expect(csv.status).toBe(200);
      const lines = csv.text.trim().split('\r\n');
      expect(lines[0]).toBe(
        'term,course,courseTitle,section,assessment,score,maximumScore,revision,publishedAt',
      );
      expect(lines).toHaveLength(2);
      expect(lines[1]).toContain('"81","100","1"');
      // Feedback is not part of a transcript.
      expect(csv.text).not.toContain('methodology');

      // The other student has nothing released and gets an empty transcript.
      const other = await otherStudent.browser.get(
        '/api/grades/transcript?format=csv',
      );
      expect(other.text.trim().split('\r\n')).toHaveLength(1);
      expect(
        (await student.browser.get('/api/grades/transcript?format=docx'))
          .status,
      ).toBe(400);
      const audited = await admin.query(
        "SELECT count(*)::int AS total FROM audit_event WHERE action='grade.transcript.exported' AND actor_id=$1",
        [student.userId],
      );
      expect(audited.rows[0].total).toBeGreaterThanOrEqual(2);
    });

    it('exports the caller’s own personal data with decrypted feedback and nobody else’s', async () => {
      await releasedDraft(77);
      const response = await student.browser.get('/api/account/data-export');
      expect(response.status).toBe(200);
      expect(response.headers['content-disposition']).toBe(
        'attachment; filename="aegis-personal-data.json"',
      );
      const body = JSON.parse(response.text);
      expect(body.account.email).toBe(student.email);
      expect(body.enrollments.length).toBeGreaterThanOrEqual(1);
      expect(body.submissions.length).toBeGreaterThanOrEqual(1);
      expect(body.publishedResults).toEqual([
        expect.objectContaining({ score: 77, feedback: secretFeedback }),
      ]);
      expect(response.text).not.toContain(otherStudent.email);
      expect(response.text).not.toContain('aegis-rec:');
      // A sign-in older than five minutes must re-authenticate first.
      await admin.query(
        "UPDATE mfa_challenge SET consumed_at = consumed_at - interval '6 minutes' WHERE user_id=$1 AND consumed_at IS NOT NULL AND revoked_at IS NULL",
        [otherStudent.userId],
      );
      expect(
        (await otherStudent.browser.get('/api/account/data-export')).status,
      ).toBe(403);
      const outcomes = (
        await admin.query(
          "SELECT outcome FROM audit_event WHERE action='privacy.self-export' AND actor_id IN ($1,$2) ORDER BY created_at",
          [student.userId, otherStudent.userId],
        )
      ).rows.map((row: { outcome: string }) => row.outcome);
      expect(outcomes).toEqual(
        expect.arrayContaining(['success', 'reauthentication-required']),
      );
    });

    it('shows aggregate security figures only to a university-wide security delegation', async () => {
      const officer = await actor('Synthetic security officer');
      const scoped = await actor('Synthetic department security officer');
      await seedPrivateFileGrant(admin, {
        userId: officer.userId,
        role: 'security_officer',
        action: 'security.events.read',
        resourceKind: 'governance',
        scope: 'UNIVERSITY',
        offeringId,
        organizationId: university,
      });
      await seedPrivateFileGrant(admin, {
        userId: scoped.userId,
        role: 'security_officer',
        action: 'security.events.read',
        resourceKind: 'governance',
        scope: 'ORG_UNIT',
        offeringId,
        organizationId: department,
      });
      const view = await officer.browser.get('/api/security/dashboard');
      expect(view.status).toBe(200);
      expect(view.body).toMatchObject({
        syntheticOnly: true,
        windowHours: 24,
        authentication: expect.objectContaining({
          failedSignIns: expect.any(Number),
        }),
        sessions: expect.objectContaining({ active: expect.any(Number) }),
        workflow: expect.objectContaining({
          gradesAwaitingApproval: expect.any(Number),
        }),
        resilience: expect.objectContaining({
          auditExportBatches: expect.any(Number),
        }),
      });
      expect(view.body.sessions.active).toBeGreaterThanOrEqual(1);
      // No identifiers outside the detections: neither email addresses nor
      // UUIDs. A detection names an account or event id (never a name or
      // email) because an officer must be able to act on it.
      const { detections, ...aggregates } = view.body;
      expect(JSON.stringify(aggregates)).not.toMatch(
        /@example\.invalid|[0-9a-f]{8}-[0-9a-f]{4}-/,
      );
      expect(JSON.stringify(detections)).not.toMatch(/@example\.invalid/);
      for (const refused of [scoped, student, instructor, outsider])
        expect(
          (await refused.browser.get('/api/security/dashboard')).status,
        ).toBe(403);

      // SRS M10-03: a raised detection is listed and acknowledged exactly once,
      // by the officer only, and the acknowledgement is audited.
      const alertId = randomUUID();
      await admin.query(
        `INSERT INTO security_alert(id, rule, severity, subject_kind, subject_id,
           window_start, event_count)
         VALUES ($1, 'authorization.probing', 'high', 'account', $2,
           date_trunc('minute', clock_timestamp()), 15)`,
        [alertId, student.userId],
      );
      const listed = await officer.browser.get('/api/security/dashboard');
      expect(listed.body.detections.open.high).toBeGreaterThanOrEqual(1);
      expect(listed.body.detections.recent).toContainEqual(
        expect.objectContaining({
          id: alertId,
          rule: 'authorization.probing',
          status: 'OPEN',
          subjectId: student.userId,
          description: expect.stringContaining('probing'),
        }),
      );
      for (const refused of [scoped, student])
        expect(
          (
            await refused.post(
              `/api/security/alerts/${alertId}/acknowledge`,
              {},
            )
          ).status,
        ).toBe(403);
      expect(
        (await officer.post(`/api/security/alerts/${alertId}/acknowledge`, {}))
          .status,
      ).toBe(201);
      expect(
        (await officer.post(`/api/security/alerts/${alertId}/acknowledge`, {}))
          .status,
      ).toBe(409);
      expect(
        (await officer.post('/api/security/alerts/not-a-uuid/acknowledge', {}))
          .status,
      ).toBe(400);
      const acknowledged = await admin.query(
        'SELECT status, acknowledged_by FROM security_alert WHERE id = $1',
        [alertId],
      );
      expect(acknowledged.rows[0]).toEqual({
        status: 'ACKNOWLEDGED',
        acknowledged_by: officer.userId,
      });
      expect(
        (
          await admin.query(
            "SELECT count(*)::int AS total FROM audit_event WHERE action = 'security.alert.acknowledged' AND target_id = $1",
            [alertId],
          )
        ).rows[0].total,
      ).toBe(1);
    });
  });
});
