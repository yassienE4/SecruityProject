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
  seedAssignment,
  seedEnrollment,
  seedTeachingDuty,
} from '../helpers/assignments';
import { seedPrivateFileGrant } from '../helpers/private-files';
import { privilegePermissionKind } from '../../src/privilege-policy';
import { resetAttemptLedger } from '../helpers/attempts';
import {
  approveConfirmedDraft,
  publicationRows,
  seedPublication,
} from '../helpers/publications';
import {
  resetSubmissions,
  seedAttempt,
  seedReceipt,
} from '../helpers/submissions';
import { resetGrades, seedGradeDraft } from '../helpers/grades';
import {
  amendmentRows,
  resetAmendments,
  seedAmendment,
} from '../helpers/amendments';

const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';
const pastDue = new Date('2026-10-01T23:59:00.000Z');
const timelyReceipt = new Date('2026-09-20T10:00:00.000Z');
const laterReceipt = new Date('2026-09-25T10:00:00.000Z');
const reason = 'The second answer was marked against the wrong rubric band.';

type AmendmentView = {
  id: string;
  expectedRevision: number;
  resultingRevision: number | null;
  status: string;
  version: number;
  attemptId: string;
  attemptNumber: number | null;
  proposedScore: number;
  proposedFeedback: string;
  reason: string;
  requestedByMe: boolean;
  decidedByMe: boolean;
  requestedAt: string;
  expiresAt: string;
  decidedAt: string | null;
  expired: boolean;
  canApprove: boolean;
  canReject: boolean;
  blockers: string[];
  independenceBlockers: string[];
  description: string;
};

type PublishedView = {
  id: string;
  attemptId: string;
  attemptNumber: number | null;
  revision: number;
  score: number;
  feedback: string;
  maximumScore: number;
  publishedAt: string;
  amended: boolean;
  description: string;
};

type StudentView = {
  personId: string;
  enrollmentId: string | null;
  eligibleAttemptId: string | null;
  eligibleAttemptNumber: number | null;
  publication: { canPublish: boolean; publishedAt: string | null };
  draft: { id: string; version: number; gradeId: string } | null;
  results: PublishedView[];
  amendments: {
    gradeId: string | null;
    latestRevision: number | null;
    canRequest: boolean;
    canApprove: boolean;
    canReject: boolean;
    items: (AmendmentView & {
      assignmentId: string;
      personId: string;
      offeringId: string;
    })[];
  };
};

type AssignmentView = {
  id: string;
  maxScore: number;
  eligibilityVersion: number;
  resultsPublished: boolean;
  students: StudentView[];
};

type Marking = { manageable: boolean; items: AssignmentView[] };

type Results = {
  manageable: boolean;
  items: {
    assignmentId: string;
    resultsPublished: boolean;
    result:
      | (PublishedView & {
          correctionReason: string | null;
          history: PublishedView[];
        })
      | null;
  }[];
};

type AmendmentList = {
  syntheticOnly: boolean;
  requirement: string;
  pendingReview: boolean;
  items: (AmendmentView & {
    assignmentId: string;
    personId: string;
    offeringId: string;
    canRequestInOffering: boolean;
  })[];
  truncated: boolean;
};

/**
 * Independently approved grade amendments through HTTP, real PostgreSQL and the
 * real SQL guards.
 *
 * The promise this slice makes is narrow: a published revision is immutable, and
 * the only way a mark changes is one exact reasoned proposal, decided by a
 * different person, re-checked inside the committing transaction, that appends
 * exactly the next revision with the frozen denominator unchanged and the audit
 * row in the same transaction.
 */
describe('independently approved grade amendments through HTTP and real PostgreSQL', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let runtimePool: Pool;
  let instructor: Actor;
  let coordinator: Actor;
  let secondCoordinator: Actor;
  let linkedInstructor: Actor;
  let linkedCoordinator: Actor;
  let teachingAssistant: Actor;
  let siblingCoordinator: Actor;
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
  let enrollmentId: string;
  let otherEnrollmentId: string;
  let attemptId: string;
  let secondAttemptId: string;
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
    instructor = await actor('Synthetic amendment instructor');
    coordinator = await actor('Synthetic amendment coordinator');
    secondCoordinator = await actor('Synthetic second amendment coordinator');
    linkedInstructor = await actor('Synthetic linked amendment instructor');
    linkedCoordinator = await actor('Synthetic linked amendment coordinator');
    teachingAssistant = await actor('Synthetic amendment assistant');
    siblingCoordinator = await actor('Synthetic sibling amendment coordinator');
    student = await actor('Synthetic amended student');
    otherStudent = await actor('Synthetic second amended student');

    const existing = await admin.query(
      "SELECT id FROM org_unit WHERE kind='UNIVERSITY'",
    );
    university =
      existing.rows[0]?.id ??
      (await seedOrgUnit(admin, {
        kind: 'UNIVERSITY',
        code: 'AMD-UNI',
        name: 'Synthetic University',
      }));
    [department, otherDepartment] = await twoDepartments();
    term = await seedAcademicTerm(admin, {
      code: `T-AMD-${short()}`,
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

    // The requester: a live teaching duty plus the exact reviewed request action.
    await staff(instructor, offeringId, 'instructor', [
      'grade.draft',
      'grade.read',
      'grade.publish',
      'amendment.request',
    ]);
    // The reviewer: a second person holding the reviewed decision actions.
    // A coordinator holds neither `grade.draft` nor `grade.read`, so approval is
    // genuinely a different action rather than a wider grade grant.
    await staff(coordinator, offeringId, 'course_coordinator', [
      'amendment.request',
      'amendment.approve',
      'amendment.reject',
    ]);
    await staff(secondCoordinator, offeringId, 'course_coordinator', [
      'amendment.request',
      'amendment.approve',
      'amendment.reject',
    ]);
    // A teacher who is also taking the module: a live duty *and* an enrollment.
    await staff(linkedInstructor, offeringId, 'instructor', [
      'grade.draft',
      'grade.read',
      'amendment.request',
    ]);
    await enroll(linkedInstructor, offeringId);
    // A coordinator who is also taking the module: the own-record conflict has to
    // stop them even holding a genuine decision action.
    await enroll(linkedCoordinator, offeringId);
    await staff(linkedCoordinator, offeringId, 'course_coordinator', [
      'amendment.approve',
      'amendment.reject',
    ]);
    // A teaching assistant holding a *planted* amendment grant: the reviewed
    // catalog does not make the role eligible for either action, so the grant is
    // inert.
    await staff(teachingAssistant, offeringId, 'teaching_assistant', [
      'grade.draft',
      'grade.read',
      'amendment.request',
      'amendment.approve',
      'amendment.reject',
    ]);
    // A coordinator in a different delivery.
    await staff(siblingCoordinator, siblingOfferingId, 'course_coordinator', [
      'amendment.approve',
      'amendment.reject',
    ]);
    void foreignOfferingId;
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
          code: `FAC-AMD-${short()}`,
          name: 'Synthetic Faculty of Amendment',
        }));
      distinct.push({
        id: await seedOrgUnit(admin, {
          kind: 'DEPARTMENT',
          parentId: faculty,
          code: `DEP-AMD-${short()}`,
          name: 'Synthetic Department of Amendment',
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
        code: `AMD-${short()}`,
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
    role: 'instructor' | 'teaching_assistant' | 'course_coordinator',
    actions: readonly string[],
  ) {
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
        resourceKind: 'grade',
        offeringId: offering,
        organizationId: university,
      });
  }

  /**
   * Adds one narrow grant to an existing live role assignment, without touching
   * the teaching duty. Used where a test must restore an action without
   * re-assigning a duty the offering already has.
   *
   * The resource kind is derived from the action by the same function the
   * privilege catalog uses, so a fixture can never mint a grant shape the
   * runtime predicate would not read — which is what made an earlier version of
   * this test pass a `grade` grant for `assignment.edit`.
   */
  async function grant(
    acting: Actor,
    offering: string,
    role: 'instructor' | 'course_coordinator',
    action: string,
  ) {
    await seedPrivateFileGrant(admin, {
      userId: acting.userId,
      role,
      action,
      resourceKind: privilegePermissionKind(action),
      offeringId: offering,
      organizationId: university,
    });
  }

  async function enroll(
    acting: Actor,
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
        resourceKind: 'attempt',
        offeringId: offering,
        organizationId: university,
      });
    await seedPrivateFileGrant(admin, {
      userId: acting.userId,
      role: 'student',
      action: 'grade.read',
      resourceKind: 'grade',
      offeringId: offering,
      organizationId: university,
    });
    return id;
  }

  async function cleanAttempt(
    acting: Actor,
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
   * A second *account* may belong to an existing person: independence is a
   * property of people, so an alternate account is exactly the shape a test must
   * be able to build without inventing a second identity.
   */
  async function actor(
    displayName: string,
    options: { personId?: string } = {},
  ) {
    const browser = request.agent(runtime.application.getHttpServer());
    async function post(path: string, body: object) {
      const csrf = (await browser.get('/api/auth/csrf')).body.csrfToken;
      return browser
        .post(path)
        .set('origin', origin)
        .set('x-csrf-token', csrf)
        .send(body);
    }
    const personId = options.personId ?? randomUUID();
    const userId = randomUUID();
    const email = `amendment-${userId}@example.invalid`;
    const token = randomBytes(32).toString('base64url');
    // An alternate account reuses its person rather than inserting a second
    // identity: `person_pkey` correctly refuses a duplicate.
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

  async function marking(acting: Actor, assignment = assignmentId) {
    const response = await acting.browser.get(
      `/api/grades/assignments?assignmentId=${assignment}`,
    );
    expect(response.status).toBe(200);
    return response.body as Marking;
  }

  async function rowFor(
    acting: Actor,
    personId: string,
    assignment = assignmentId,
  ) {
    const body = await marking(acting, assignment);
    const item = body.items.find((entry) => entry.id === assignment);
    return {
      body,
      item,
      student: item?.students.find((entry) => entry.personId === personId),
    };
  }

  /**
   * Publish one student's first result through the real #19 routes, because the
   * first revision genuinely has to be a confirmed draft and the amendment slice
   * must not be able to fake that history.
   */
  async function publishFirstResult(
    options: {
      score?: number;
      feedback?: string;
      person?: Actor;
      enrollment?: string;
      attempt?: string;
      assignment?: string;
      acting?: Actor;
    } = {},
  ) {
    const assignment = options.assignment ?? assignmentId;
    const person = options.person ?? student;
    const publisher = options.acting ?? instructor;
    const { item, student: row } = await rowFor(
      publisher,
      person.personId,
      assignment,
    );
    const created = await publisher.post('/api/grades/drafts', {
      assignmentId: assignment,
      enrollmentId: options.enrollment ?? row!.enrollmentId,
      attemptId: options.attempt ?? row!.eligibleAttemptId,
      score: options.score ?? 72,
      feedback: options.feedback ?? 'Clear method; limitations are thin.',
      expectedEligibilityVersion: item!.eligibilityVersion,
      expectedMaximumScore: item!.maxScore,
    });
    expect(created.status).toBe(201);

    // Re-read the surface at each step: the draft version is a fact about the
    // committed row, never a client-side counter carried forward.
    const afterCreate = await rowFor(publisher, person.personId, assignment);
    const confirmed = await publisher.post(
      `/api/grades/drafts/${created.body.id}/confirm`,
      {
        expectedEligibilityVersion: afterCreate.item!.eligibilityVersion,
        expectedMaximumScore: afterCreate.item!.maxScore,
        expectedVersion: afterCreate.student!.draft!.version,
      },
    );
    expect(confirmed.status).toBe(201);
    await approveConfirmedDraft(admin, { draftId: created.body.id });
    const afterConfirm = await rowFor(publisher, person.personId, assignment);
    const published = await publisher.post(
      `/api/grades/drafts/${created.body.id}/publish`,
      {
        expectedEligibilityVersion: afterConfirm.item!.eligibilityVersion,
        expectedMaximumScore: afterConfirm.item!.maxScore,
        expectedVersion: afterConfirm.student!.draft!.version,
      },
    );
    expect(published.status).toBe(201);
    return published.body.publication as PublishedView;
  }

  /** The container identifier a proposal must name, read from the surface. */
  async function gradeIdFor(person: Actor = student) {
    const { student: row } = await rowFor(instructor, person.personId);
    const gradeId = row!.amendments.gradeId;
    expect(gradeId).not.toBeNull();
    return gradeId!;
  }

  function proposal(gradeId: string, overrides: Record<string, unknown> = {}) {
    return {
      gradeId,
      expectedRevision: 1,
      attemptId,
      proposedScore: 85,
      proposedFeedback:
        'Awarded the upper band: the second answer did apply the rubric.',
      reason,
      ...overrides,
    };
  }

  /**
   * A refusal is a status, never a reason code.
   *
   * `SafeErrorFilter` deliberately answers with `request-rejected` alone: the
   * *why* lives on the surface the marker reads (the published revision, the
   * frozen maximum, the open request), not in an error envelope a client could
   * mine for internal state. Asserting the empty envelope is therefore part of
   * the contract, not a missing assertion.
   */
  function expectOpaqueRefusal(response: { status: number; body: unknown }) {
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ status: 'request-rejected' });
  }

  async function requestAmendment(
    acting: Actor,
    body: Record<string, unknown>,
  ) {
    return acting.post('/api/amendments', body);
  }

  async function decide(
    acting: Actor,
    id: string,
    decision: 'APPROVE' | 'REJECT',
    expectedVersion: number,
  ) {
    return acting.post(`/api/amendments/${id}/decision`, {
      decision,
      expectedVersion,
    });
  }

  it('appends exactly the approved correction as the next immutable revision and keeps both revisions readable', async () => {
    const first = await publishFirstResult();
    expect(first.revision).toBe(1);
    const gradeId = await gradeIdFor();

    const proposed = await requestAmendment(instructor, proposal(gradeId));
    expect(proposed.status).toBe(201);
    expect(proposed.body.item).toMatchObject({
      expectedRevision: 1,
      resultingRevision: null,
      status: 'PENDING',
      version: 0,
      attemptId,
      proposedScore: 85,
      reason,
      requestedByMe: true,
      // The requester's own record is never presented as decidable by them.
      canApprove: false,
      canReject: false,
      expired: false,
    });
    expect(proposed.body.item.independenceBlockers).toEqual([
      'APPROVER_IS_REQUESTER',
    ]);
    // The requester reads *why* they cannot decide it, not a generic failure.
    expect(proposed.body.item.description).toMatch(/different person/);
    // Nothing was published by creating the proposal.
    expect(await publicationRows(admin, assignmentId)).toHaveLength(1);

    // The reviewer reads the same record and is offered the decision; the
    // requester's account identifier is never emitted, only "was this me".
    const listed = await coordinator.browser.get('/api/amendments?limit=10');
    expect(listed.status).toBe(200);
    const item = (listed.body as AmendmentList).items.find(
      (entry) => entry.id === proposed.body.item.id,
    )!;
    expect(item.requestedByMe).toBe(false);
    expect(item.canApprove).toBe(true);
    expect(item.canReject).toBe(true);
    expect(item.proposedScore).toBe(85);
    expect(item.proposedFeedback).toContain('upper band');
    expect(item.reason).toBe(reason);
    // SRS M07-02: at rest, both free-text fields are AES-GCM envelopes.
    const sealed = (
      await admin.query(
        'SELECT proposed_feedback_plaintext AS feedback, reason FROM grade_amendment WHERE id=$1',
        [proposed.body.item.id],
      )
    ).rows[0] as { feedback: string; reason: string };
    expect(sealed.feedback).toMatch(/^aegis-rec:v2:[0-9a-f-]{36}:/);
    expect(sealed.reason).toMatch(/^aegis-rec:v2:[0-9a-f-]{36}:/);
    expect(sealed.reason).not.toContain('rubric');
    expect(JSON.stringify(listed.body)).not.toContain(instructor.userId);
    expect((listed.body as AmendmentList).pendingReview).toBe(true);

    const before = await eligibilityVersion(admin, assignmentId);
    const approved = await decide(
      coordinator,
      proposed.body.item.id,
      'APPROVE',
      0,
    );
    expect(approved.status).toBe(201);
    expect(approved.body.item).toMatchObject({
      status: 'APPROVED',
      version: 1,
      resultingRevision: 2,
      decidedByMe: true,
      canApprove: false,
      canReject: false,
    });
    expect(approved.body.item.description).toMatch(
      /earlier revision remains readable/,
    );

    // Exactly one new revision, carrying the approved payload byte for byte and
    // the predecessor's frozen denominator.
    const revisions = await publicationRows(admin, assignmentId);
    expect(revisions).toHaveLength(2);
    expect(revisions[1]).toMatchObject({
      assignmentId,
      enrollmentId,
      personId: student.personId,
      attemptId,
      revision: 2,
      score: 85,
      feedback:
        'Awarded the upper band: the second answer did apply the rubric.',
      maximumScore: 100,
      publishedBy: coordinator.userId,
    });
    expect(revisions[1]!.amendmentId).toBe(proposed.body.item.id);
    // The predecessor is untouched: no in-place rewrite of history.
    expect(revisions[0]).toMatchObject({
      revision: 1,
      score: 72,
      amendmentId: null,
    });
    expect(await eligibilityVersion(admin, assignmentId)).toBe(before + 1);

    // The student sees the sequence, the correction and the reason, and the
    // denominator never changed.
    const results = await student.browser.get('/api/grades/results');
    expect(results.status).toBe(200);
    const mine = (results.body as Results).items.find(
      (entry) => entry.assignmentId === assignmentId,
    )!;
    expect(mine.result).toMatchObject({
      revision: 2,
      score: 85,
      maximumScore: 100,
      amended: true,
      correctionReason: reason,
    });
    expect(mine.result!.history.map((entry) => entry.revision)).toEqual([1, 2]);
    expect(mine.result!.history[0]).toMatchObject({
      revision: 1,
      score: 72,
      amended: false,
    });

    // The mandatory audit rows committed with the change.
    const audit = await admin.query(
      `SELECT action, outcome, actor_id AS "actorId", target_id AS "targetId"
         FROM audit_event
         WHERE target_id=$1
         AND action IN ('grade.amendment.requested','grade.amendment.approved')
         ORDER BY created_at`,
      [proposed.body.item.id],
    );
    expect(audit.rows).toEqual(
      expect.arrayContaining([
        {
          action: 'grade.amendment.requested',
          outcome: 'success',
          actorId: instructor.userId,
          targetId: proposed.body.item.id,
        },
        {
          action: 'grade.amendment.approved',
          outcome: 'success',
          actorId: coordinator.userId,
          targetId: proposed.body.item.id,
        },
      ]),
    );

    // A decision is final: replaying it is a conflict and appends nothing.
    expect(
      (await decide(coordinator, proposed.body.item.id, 'REJECT', 1)).status,
    ).toBe(409);
    expect(await publicationRows(admin, assignmentId)).toHaveLength(2);
  }, 240000);

  // AUTH-02 (Shannon 2026-11-28): approving a changed mark is a sensitive
  // approval under P01, so it needs MFA completed within the last five minutes.
  it('refuses a decision from a reviewer whose MFA is older than five minutes', async () => {
    await publishFirstResult();
    const proposed = await requestAmendment(
      instructor,
      proposal(await gradeIdFor()),
    );
    expect(proposed.status).toBe(201);
    const id: string = proposed.body.item.id;
    const original = (
      await admin.query(
        'SELECT id, consumed_at FROM mfa_challenge WHERE user_id=$1 AND revoked_at IS NULL AND consumed_at IS NOT NULL',
        [coordinator.userId],
      )
    ).rows[0];
    await admin.query(
      "UPDATE mfa_challenge SET consumed_at=clock_timestamp()-interval '6 minutes' WHERE id=$1",
      [original.id],
    );
    try {
      // Still a live session for ordinary reads.
      expect(
        (await coordinator.browser.get('/api/amendments?limit=10')).status,
      ).toBe(200);
      for (const decision of ['APPROVE', 'REJECT'] as const)
        expect((await decide(coordinator, id, decision, 0)).status).toBe(403);
    } finally {
      await admin.query('UPDATE mfa_challenge SET consumed_at=$1 WHERE id=$2', [
        original.consumed_at,
        original.id,
      ]);
    }
    expect(await publicationRows(admin, assignmentId)).toHaveLength(1);
    const denials = await admin.query(
      "SELECT count(*)::int AS count FROM audit_event WHERE action='grade.amendment.denied' AND outcome='denied' AND actor_id=$1 AND target_id=$2",
      [coordinator.userId, id],
    );
    expect(denials.rows[0].count).toBe(2);
    // Once fresh again, the same reviewer decides normally.
    expect((await decide(coordinator, id, 'APPROVE', 0)).status).toBe(201);
  }, 240000);

  it('binds the exact attempt the requester named and never re-selects another one', async () => {
    // Both attempts exist before anything is published, so the published revision
    // binds the one the marker actually selected (the later clean one) and the
    // earlier one remains a genuine, different subject for a correction.
    const secondAttempt = await cleanAttempt(
      student,
      enrollmentId,
      offeringId,
      assignmentId,
      laterReceipt,
    );
    const first = await publishFirstResult({ attempt: secondAttempt });
    expect(first.attemptId).toBe(secondAttempt);
    const gradeId = await gradeIdFor();

    // A proposal that keeps the published attempt, score and feedback changes
    // nothing and is refused.
    const unchanged = await requestAmendment(
      instructor,
      proposal(gradeId, {
        attemptId: secondAttempt,
        proposedScore: 72,
        proposedFeedback: 'Clear method; limitations are thin.',
      }),
    );
    expect(unchanged.status).toBe(409);
    // The reason code is not in the envelope; the proposal changed nothing, so
    // nothing was recorded and the surface still shows the request form.
    expectOpaqueRefusal(unchanged);

    // Naming the *earlier* attempt is a real change of what was assessed, and the
    // approved revision binds that exact attempt rather than re-selecting the one
    // the selection rule would pick today.
    const proposed = await requestAmendment(
      instructor,
      proposal(gradeId, {
        attemptId,
        proposedScore: 90,
        proposedFeedback: 'The earlier attempt is the one that was assessed.',
      }),
    );
    expect(proposed.status).toBe(201);
    expect(proposed.body.item.attemptId).toBe(attemptId);
    expect(
      (await decide(coordinator, proposed.body.item.id, 'APPROVE', 0)).status,
    ).toBe(201);
    const revisions = await publicationRows(admin, assignmentId);
    expect(revisions[1]).toMatchObject({
      revision: 2,
      attemptId,
      score: 90,
      maximumScore: 100,
    });
    // Revision 1 still names the attempt it always did, and the *newer* clean
    // attempt was never silently substituted for the named one.
    expect(revisions[0]!.attemptId).toBe(secondAttempt);
    expect(revisions[1]!.attemptId).not.toBe(secondAttempt);
  }, 240000);

  it('refuses a self, linked-person, ineligible-role or out-of-scope requester and reviewer', async () => {
    await publishFirstResult();
    const gradeId = await gradeIdFor();

    // A student cannot propose: they hold no reviewed request action, and one on
    // the wrong resource kind would be inert anyway.
    expect((await requestAmendment(student, proposal(gradeId))).status).toBe(
      403,
    );
    // A teaching assistant holding a *planted* amendment grant is not made
    // eligible by it: the reviewed catalog decides, not the grant row.
    expect(
      (await requestAmendment(teachingAssistant, proposal(gradeId))).status,
    ).toBe(403);
    // A teacher who is also a student of this delivery is conflicted, so they
    // cannot propose either.
    expect(
      (await requestAmendment(linkedInstructor, proposal(gradeId))).status,
    ).toBe(403);
    // A coordinator in a different delivery has no authority here.
    expect(
      (await requestAmendment(siblingCoordinator, proposal(gradeId))).status,
    ).toBe(403);
    // An identifier that is not visible to the caller is a uniform denial, never
    // an existence oracle.
    expect(
      (await requestAmendment(instructor, proposal(randomUUID()))).status,
    ).toBe(403);
    expect(await amendmentRows(admin, assignmentId)).toEqual([]);

    const proposed = await requestAmendment(instructor, proposal(gradeId));
    expect(proposed.status).toBe(201);
    const id = proposed.body.item.id;

    // The requester cannot decide their own request, whoever they name.
    expect((await decide(instructor, id, 'APPROVE', 0)).status).toBe(403);
    // Neither can the teaching assistant with a planted approval grant...
    expect((await decide(teachingAssistant, id, 'APPROVE', 0)).status).toBe(
      403,
    );
    // ...nor a coordinator who is enrolled in the delivery (own-record conflict)...
    expect((await decide(linkedCoordinator, id, 'APPROVE', 0)).status).toBe(
      403,
    );
    // ...nor a coordinator holding the action in a different delivery.
    expect((await decide(siblingCoordinator, id, 'APPROVE', 0)).status).toBe(
      403,
    );
    // A second account of the *requester's person* is the same person, so it is
    // not an independent reviewer. The account genuinely holds the action; only
    // person identity refuses it. The duty is deliberately *not* re-assigned: a
    // person holds at most one live teaching duty per offering, which is exactly
    // why an alternate account shares the one this person already has.
    const alternate = await actor(
      'Synthetic second account of the instructor',
      {
        personId: instructor.personId,
      },
    );
    await grant(
      alternate,
      offeringId,
      'course_coordinator',
      'amendment.approve',
    );
    await grant(
      alternate,
      offeringId,
      'course_coordinator',
      'amendment.reject',
    );
    expect((await decide(alternate, id, 'APPROVE', 0)).status).toBe(403);

    // Nothing above recorded a decision or a revision.
    const rows = await amendmentRows(admin, assignmentId);
    expect(rows[0]).toMatchObject({ id, status: 'PENDING', version: 0 });
    expect(rows[0]!.decidedBy).toBeNull();
    expect(await publicationRows(admin, assignmentId)).toHaveLength(1);

    // The independent coordinator is the one who can decide it.
    expect((await decide(coordinator, id, 'APPROVE', 0)).status).toBe(201);
  }, 240000);

  it('refuses a stale revision, an unchanged payload, an out-of-range score and a bad attempt without writing anything', async () => {
    // A live attempt whose scan *failed* exists before publication, because a
    // submission attempt can no longer be created once a result is released. It
    // is never selected, and a proposal naming it must be refused as unclean.
    const rejectedReceipt = await seedReceipt(admin, {
      offeringId,
      ownerPersonId: student.personId,
      state: 'REJECTED',
    });
    const rejectedAttempt = await seedAttempt(admin, {
      assignmentId,
      enrollmentId,
      offeringId,
      personId: student.personId,
      privateFileId: rejectedReceipt,
      createdBy: student.userId,
    });
    await publishFirstResult();
    const gradeId = await gradeIdFor();

    // Naming a revision that was never published for this container.
    const stale = await requestAmendment(
      instructor,
      proposal(gradeId, { expectedRevision: 2 }),
    );
    expect(stale.status).toBe(409);
    expectOpaqueRefusal(stale);

    // Naming the published attempt, score and feedback changes nothing.
    const unchanged = await requestAmendment(
      instructor,
      proposal(gradeId, {
        proposedScore: 72,
        proposedFeedback: 'Clear method; limitations are thin.',
        attemptId,
      }),
    );
    expectOpaqueRefusal(unchanged);

    // The score bound is the *frozen* maximum, not the reviewed schema ceiling.
    const outOfRange = await requestAmendment(
      instructor,
      proposal(gradeId, { proposedScore: 101 }),
    );
    expectOpaqueRefusal(outOfRange);

    // Another student's attempt is not this caller's record: a uniform denial,
    // never a hint that the attempt exists.
    expect(
      (
        await requestAmendment(
          instructor,
          proposal(gradeId, { attemptId: otherAttemptId }),
        )
      ).status,
    ).toBe(403);
    // An attempt identifier that exists nowhere is the same answer.
    expect(
      (
        await requestAmendment(
          instructor,
          proposal(gradeId, { attemptId: randomUUID() }),
        )
      ).status,
    ).toBe(403);
    // A live attempt with a failed scan cannot be the assessed work.
    const unclean = await requestAmendment(
      instructor,
      proposal(gradeId, { attemptId: rejectedAttempt, proposedScore: 40 }),
    );
    expect(unclean.status).toBe(409);
    expectOpaqueRefusal(unclean);

    // No proposal survived any refusal.
    expect(await amendmentRows(admin, assignmentId)).toEqual([]);
    expect(await publicationRows(admin, assignmentId)).toHaveLength(1);

    // One live request per published revision: a second competing proposal for
    // the same revision is refused rather than silently queued.
    const first = await requestAmendment(instructor, proposal(gradeId));
    expect(first.status).toBe(201);
    const second = await requestAmendment(
      instructor,
      proposal(gradeId, { proposedScore: 78 }),
    );
    expect(second.status).toBe(409);
    expectOpaqueRefusal(second);
    expect(await amendmentRows(admin, assignmentId)).toHaveLength(1);

    // A changed payload is a new request, never an edit of the recorded one; and
    // there is no route that rewrites a proposal at all.
    const id = first.body.item.id;
    const csrf = (await instructor.browser.get('/api/auth/csrf')).body
      .csrfToken;
    for (const [method, path] of [
      ['post', `/api/amendments/${id}`],
      ['post', `/api/amendments/${id}/update`],
      ['put', `/api/amendments/${id}/decision`],
      ['delete', `/api/amendments/${id}`],
    ] as const) {
      const response = await instructor.browser[method](path)
        .set('origin', origin)
        .set('x-csrf-token', csrf);
      expect([404, 405]).toContain(response.status);
    }
    const stored = await amendmentRows(admin, assignmentId);
    expect(stored[0]).toMatchObject({ proposedScore: 85, status: 'PENDING' });

    // A rejected request does not block a fresh one for the same revision.
    expect((await decide(coordinator, id, 'REJECT', 0)).status).toBe(201);
    const afterReject = await requestAmendment(
      instructor,
      proposal(gradeId, { proposedScore: 78 }),
    );
    expect(afterReject.status).toBe(201);
    expect(await publicationRows(admin, assignmentId)).toHaveLength(1);
  }, 240000);

  it('refuses to decide a request once its requester has lost the authority they proposed under', async () => {
    await publishFirstResult();
    const gradeId = await gradeIdFor();
    const proposed = await requestAmendment(instructor, proposal(gradeId));
    expect(proposed.status).toBe(201);

    // The requester's delegation is revoked between the proposal and the
    // decision. The decision re-derives their authority in the committing
    // transaction, so it is refused rather than approved against stale authority.
    await admin.query(
      `UPDATE permission_grant SET revoked_at=clock_timestamp()
        WHERE action LIKE 'amendment.%'
        AND assignment_id IN (
          SELECT id FROM role_assignment WHERE user_id=$1 AND revoked_at IS NULL
        )`,
      [instructor.userId],
    );
    const refused = await decide(
      coordinator,
      proposed.body.item.id,
      'APPROVE',
      0,
    );
    expect(refused.status).toBe(409);
    const rows = await amendmentRows(admin, assignmentId);
    expect(rows[0]).toMatchObject({ status: 'PENDING', version: 0 });
    expect(rows[0]!.decidedBy).toBeNull();
    expect(await publicationRows(admin, assignmentId)).toHaveLength(1);

    // The reason a reviewer reads is on the surface they act on, not in the
    // status-only error envelope.
    const listed = await coordinator.browser.get('/api/amendments?limit=10');
    const item = (listed.body as AmendmentList).items.find(
      (entry) => entry.id === proposed.body.item.id,
    )!;
    expect(item.blockers).toEqual(['REQUESTER_NO_LONGER_ELIGIBLE']);
    expect(item.canApprove).toBe(false);
    expect(item.description).toMatch(/no longer holds the current academic/);

    // A fresh decision is possible once the authority is genuinely back, which
    // proves the refusal was about the delegation rather than the request.
    await grant(instructor, offeringId, 'instructor', 'amendment.request');
    expect(
      (await decide(coordinator, proposed.body.item.id, 'APPROVE', 0)).status,
    ).toBe(201);
    expect(await publicationRows(admin, assignmentId)).toHaveLength(2);
  }, 240000);

  it('refuses an expired request and never approves it', async () => {
    await publishFirstResult();
    const gradeId = await gradeIdFor();
    // The expiry instant is server-written and immutable, so an expired request
    // is produced by writing a genuine one with a one-second window and letting
    // it lapse.
    const id = await seedAmendment(admin, {
      gradeId,
      assignmentId,
      enrollmentId,
      personId: student.personId,
      offeringId,
      attemptId,
      proposedScore: 88,
      proposedFeedback: 'A corrected mark.',
      reason,
      requestedBy: instructor.userId,
      expiresAt: new Date(Date.now() + 1000),
    });
    await new Promise((resolve) => setTimeout(resolve, 1300));

    const refused = await decide(coordinator, id, 'APPROVE', 0);
    expect(refused.status).toBe(409);
    const listed = await coordinator.browser.get('/api/amendments?limit=10');
    const item = (listed.body as AmendmentList).items.find(
      (entry) => entry.id === id,
    )!;
    expect(item.blockers).toEqual(['REQUEST_EXPIRED']);
    expect(item.expired).toBe(true);
    expect(item.canApprove).toBe(false);
    expect(item.description).toMatch(/expired before it was decided/);
    expect(await publicationRows(admin, assignmentId)).toHaveLength(1);
    expect((await amendmentRows(admin, assignmentId))[0]!.status).toBe(
      'PENDING',
    );
  }, 240000);

  it('lets exactly one of two simultaneous incompatible decisions win and never appends a second revision', async () => {
    await publishFirstResult();
    const gradeId = await gradeIdFor();
    const proposed = await requestAmendment(instructor, proposal(gradeId));
    expect(proposed.status).toBe(201);
    const id = proposed.body.item.id;

    const [approve, reject] = await Promise.all([
      decide(coordinator, id, 'APPROVE', 0),
      decide(secondCoordinator, id, 'REJECT', 0),
    ]);
    const statuses = [approve.status, reject.status].sort();
    // One decision commits; the loser is a conflict and appends nothing.
    expect(statuses).toEqual([201, 409]);

    const rows = await amendmentRows(admin, assignmentId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.version).toBe(1);
    const revisions = await publicationRows(admin, assignmentId);
    if (rows[0]!.status === 'APPROVED') {
      expect(revisions).toHaveLength(2);
      expect(revisions[1]!.amendmentId).toBe(id);
      expect(revisions[1]!.score).toBe(85);
    } else {
      expect(rows[0]!.status).toBe('REJECTED');
      expect(revisions).toHaveLength(1);
    }
    // Exactly one decision audit row exists, never two.
    const decisions = await admin.query(
      `SELECT action FROM audit_event
        WHERE target_id=$1
        AND action IN ('grade.amendment.approved','grade.amendment.rejected')`,
      [id],
    );
    expect(decisions.rows).toHaveLength(1);
  }, 240000);

  it('keeps the one approved-amendment exception available in an archived delivery and nothing broader', async () => {
    await publishFirstResult();
    const gradeId = await gradeIdFor();
    await admin.query("UPDATE offering SET status='CLOSED' WHERE id=$1", [
      offeringId,
    ]);
    await admin.query("UPDATE offering SET status='ARCHIVED' WHERE id=$1", [
      offeringId,
    ]);

    // Ordinary academic mutation stays refused in an archived delivery, so the
    // exception below is the amendment path alone rather than a general reopening.
    // The caller genuinely holds both ordinary actions, so each refusal is the
    // archive rule rather than a missing grant.
    await grant(instructor, offeringId, 'instructor', 'assignment.edit');
    await grant(instructor, offeringId, 'instructor', 'extension.record');
    const version = (
      await admin.query('SELECT version FROM assignment WHERE id=$1', [
        assignmentId,
      ])
    ).rows[0].version as number;
    expect(
      (
        await instructor.post(`/api/assignments/${assignmentId}/update`, {
          title: 'Post-archive edit',
          expectedVersion: version,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await instructor.post(`/api/assignments/${assignmentId}/extensions`, {
          enrollmentId,
          newDueAt: '2027-01-30T23:59:00.000Z',
          reason: 'Post-archive extension.',
        })
      ).status,
    ).toBe(409);

    // The amendment flow still works: a completed teaching period keeps exactly
    // this controlled correction path.
    const proposed = await requestAmendment(instructor, proposal(gradeId));
    expect(proposed.status).toBe(201);
    expect(
      (await decide(coordinator, proposed.body.item.id, 'APPROVE', 0)).status,
    ).toBe(201);
    const revisions = await publicationRows(admin, assignmentId);
    expect(revisions).toHaveLength(2);
    expect(revisions[1]).toMatchObject({ revision: 2, score: 85 });
    expect(revisions[1]!.maximumScore).toBe(100);
  }, 240000);

  it('rolls the decision back when the mandatory audit write fails', async () => {
    await publishFirstResult();
    const gradeId = await gradeIdFor();
    const proposed = await requestAmendment(instructor, proposal(gradeId));
    expect(proposed.status).toBe(201);

    await admin.query('REVOKE INSERT ON audit_event FROM aegis_api');
    try {
      expect(
        (await decide(coordinator, proposed.body.item.id, 'APPROVE', 0)).status,
      ).toBe(500);
    } finally {
      await admin.query('GRANT INSERT ON audit_event TO aegis_api');
    }
    // The approval, the revision and the audit row are one transaction: a failed
    // audit leaves the request pending and publishes nothing.
    const rows = await amendmentRows(admin, assignmentId);
    expect(rows[0]).toMatchObject({ status: 'PENDING', version: 0 });
    expect(rows[0]!.resultingRevision).toBeNull();
    expect(await publicationRows(admin, assignmentId)).toHaveLength(1);

    // The same decision succeeds once the audit can be written.
    expect(
      (await decide(coordinator, proposed.body.item.id, 'APPROVE', 0)).status,
    ).toBe(201);
    expect(await publicationRows(admin, assignmentId)).toHaveLength(2);
  }, 240000);

  it('refuses every invalid amendment and revision at the SQL boundary', async () => {
    await publishFirstResult();
    const gradeId = await gradeIdFor();

    // A stored proposal for the current revision, written directly through the
    // guard, so the negative cases below each start from one accepted shape.
    const pendingId = await seedAmendment(admin, {
      gradeId,
      assignmentId,
      enrollmentId,
      personId: student.personId,
      offeringId,
      attemptId,
      proposedScore: 85,
      proposedFeedback: 'A corrected mark.',
      reason,
      requestedBy: instructor.userId,
    });

    // A request that corrects a revision that was never published is refused.
    await expect(
      seedAmendment(admin, {
        gradeId,
        assignmentId,
        enrollmentId,
        personId: student.personId,
        offeringId,
        attemptId,
        expectedRevision: 3,
        proposedScore: 85,
        requestedBy: instructor.userId,
      }),
    ).rejects.toThrow(/must correct a published revision/);
    // A score outside the frozen denominator is refused at the boundary too.
    await expect(
      seedAmendment(admin, {
        gradeId,
        assignmentId,
        enrollmentId,
        personId: student.personId,
        offeringId,
        attemptId,
        proposedScore: 101,
        requestedBy: instructor.userId,
      }),
    ).rejects.toThrow(/outside the frozen maximum score/);
    // A proposal that changes nothing is not an amendment. Feedback is stored
    // as a per-write AES-GCM envelope (SRS M07-02), so the database refuses a
    // byte-identical copy and the service compares the decrypted text before it
    // ever inserts (the HTTP "changes nothing" case above).
    const publishedFeedback = (
      await admin.query(
        'SELECT feedback_plaintext AS feedback FROM grade_publication WHERE grade_id=$1 AND revision=1',
        [gradeId],
      )
    ).rows[0].feedback as string;
    expect(publishedFeedback).toMatch(/^aegis-rec:v2:[0-9a-f-]{36}:/);
    await expect(
      seedAmendment(admin, {
        gradeId,
        assignmentId,
        enrollmentId,
        personId: student.personId,
        offeringId,
        attemptId,
        proposedScore: 72,
        proposedFeedback: publishedFeedback,
        requestedBy: instructor.userId,
      }),
    ).rejects.toThrow(/must change the published value/);
    // A student cannot request a correction to their own record.
    await expect(
      seedAmendment(admin, {
        gradeId,
        assignmentId,
        enrollmentId,
        personId: student.personId,
        offeringId,
        attemptId,
        proposedScore: 85,
        requestedBy: student.userId,
      }),
    ).rejects.toThrow(/own record/);
    // A one-character reason says nothing and is refused.
    await expect(
      seedAmendment(admin, {
        gradeId,
        assignmentId,
        enrollmentId,
        personId: student.personId,
        offeringId,
        attemptId,
        proposedScore: 85,
        reason: 'none',
        requestedBy: instructor.userId,
      }),
    ).rejects.toThrow(/reason/);

    // A later revision cannot exist without an approved amendment.
    await expect(
      seedPublication(admin, {
        gradeId,
        assignmentId,
        enrollmentId,
        personId: student.personId,
        offeringId,
        attemptId,
        publishedBy: coordinator.userId,
        revision: 2,
        score: 85,
        feedback: 'A corrected mark.',
        maximumScore: 100,
      }),
    ).rejects.toThrow(/approved amendment flow/);
    // ...and not with a merely *pending* one either.
    await expect(
      seedPublication(admin, {
        gradeId,
        assignmentId,
        enrollmentId,
        personId: student.personId,
        offeringId,
        attemptId,
        publishedBy: coordinator.userId,
        revision: 2,
        score: 85,
        feedback: 'A corrected mark.',
        maximumScore: 100,
        amendmentId: pendingId,
      }),
    ).rejects.toThrow(/approved amendment flow/);

    // The payload of a recorded proposal is immutable. Not even the migration
    // identity can rewrite the score, the attempt, the feedback or the reason.
    for (const [statement, values] of [
      ['UPDATE grade_amendment SET proposed_score=99 WHERE id=$1', [pendingId]],
      [
        'UPDATE grade_amendment SET attempt_id=$2 WHERE id=$1',
        [pendingId, otherAttemptId],
      ],
      [
        "UPDATE grade_amendment SET reason='a different reason entirely' WHERE id=$1",
        [pendingId],
      ],
      [
        'UPDATE grade_amendment SET expected_revision=2 WHERE id=$1',
        [pendingId],
      ],
      [
        "UPDATE grade_amendment SET proposed_feedback_plaintext='rewritten' WHERE id=$1",
        [pendingId],
      ],
    ] as const) {
      await expect(admin.query(statement, [...values])).rejects.toThrow(
        /payload is immutable|violates/,
      );
    }

    // A decision by the requester's own person is refused by the row guard, not
    // only by the service.
    await expect(
      admin.query(
        `UPDATE grade_amendment SET status='APPROVED', version=1,
           decided_by=$2, decided_at=clock_timestamp(), resulting_revision=2
         WHERE id=$1`,
        [pendingId, instructor.userId],
      ),
    ).rejects.toThrow(/Independent person required/);
    // A decision by the student's own person is refused on the same ground.
    await expect(
      admin.query(
        `UPDATE grade_amendment SET status='APPROVED', version=1,
           decided_by=$2, decided_at=clock_timestamp(), resulting_revision=2
         WHERE id=$1`,
        [pendingId, student.userId],
      ),
    ).rejects.toThrow(/own record|Independent person required/);
    // An approval must commit exactly the next revision.
    await expect(
      admin.query(
        `UPDATE grade_amendment SET status='APPROVED', version=1,
           decided_by=$2, decided_at=clock_timestamp(), resulting_revision=9
         WHERE id=$1`,
        [pendingId, coordinator.userId],
      ),
    ).rejects.toThrow(/exactly the next revision/);
    // A decision must actually decide, and must advance the version once.
    await expect(
      admin.query(
        `UPDATE grade_amendment SET version=1,
           decided_by=$2, decided_at=clock_timestamp()
         WHERE id=$1`,
        [pendingId, coordinator.userId],
      ),
    ).rejects.toThrow(/decision must decide/);
    // An amendment is never deleted.
    await expect(
      admin.query('DELETE FROM grade_amendment WHERE id=$1', [pendingId]),
    ).rejects.toThrow(/cannot be deleted/);

    // The runtime role may propose and decide — but a decision must advance the
    // version exactly once, so flipping the status without the bump is refused
    // even for the role the API itself signs in as. This is checked while the
    // request is still pending: once it is decided, finality fires first and
    // would prove a weaker thing.
    await expect(
      asRuntimeRole(
        "UPDATE grade_amendment SET status='REJECTED' WHERE id=$1",
        [pendingId],
      ),
    ).rejects.toThrow(/advances the version exactly once/);

    // The genuine decision is accepted once, as the migration identity, and then
    // the appended revision must equal the approved payload exactly.
    await admin.query(
      `UPDATE grade_amendment SET status='APPROVED', version=1,
         decided_by=$2, decided_at=clock_timestamp(), resulting_revision=2
       WHERE id=$1`,
      [pendingId, coordinator.userId],
    );
    const approved = {
      gradeId,
      assignmentId,
      enrollmentId,
      personId: student.personId,
      offeringId,
      attemptId,
      publishedBy: coordinator.userId,
      revision: 2,
      score: 85,
      feedback: 'A corrected mark.',
      maximumScore: 100,
      amendmentId: pendingId,
    };
    // A re-scaled denominator is refused: the frozen maximum is carried forward.
    await expect(
      seedPublication(admin, { ...approved, maximumScore: 80 }),
    ).rejects.toThrow(
      /frozen maximum score|exactly the approved amendment payload/,
    );
    // A fabricated score is not "close enough".
    await expect(
      seedPublication(admin, { ...approved, score: 86 }),
    ).rejects.toThrow(/exactly the approved amendment payload/);
    // Neither is rewritten feedback or a different attempt.
    await expect(
      seedPublication(admin, { ...approved, feedback: 'A different comment' }),
    ).rejects.toThrow(/exactly the approved amendment payload/);
    await expect(
      seedPublication(admin, {
        ...approved,
        attemptId: secondAttemptAt(attemptId),
      }),
    ).rejects.toThrow(/exactly the approved amendment payload/);
    // Neither is a different container.
    await expect(
      seedPublication(admin, {
        ...approved,
        enrollmentId: otherEnrollmentId,
        personId: otherStudent.personId,
      }),
    ).rejects.toThrow(
      /approved amendment container|exactly the approved amendment payload/,
    );

    const publishedId = await seedPublication(admin, approved);
    expect(publishedId).toBeTruthy();
    expect(await publicationRows(admin, assignmentId)).toHaveLength(2);
    // One amendment produces at most one revision: a second one citing the same
    // request is refused rather than appending another correction.
    await expect(
      seedPublication(admin, { ...approved, revision: 3 }),
    ).rejects.toThrow(
      /exactly the approved amendment revision|numbered in order/,
    );

    // The runtime role may propose and decide, but it holds no grant to rewrite a
    // payload, a decision or a published revision.
    for (const [statement, id, message] of [
      [
        'UPDATE grade_amendment SET proposed_score=99 WHERE id=$1',
        pendingId,
        /permission denied/,
      ],
      [
        'UPDATE grade_amendment SET attempt_id=$1 WHERE id=$1',
        pendingId,
        /permission denied/,
      ],
      [
        'DELETE FROM grade_amendment WHERE id=$1',
        pendingId,
        /permission denied/,
      ],
      [
        'UPDATE grade_publication SET score=100 WHERE id=$1',
        publishedId,
        /permission denied/,
      ],
      [
        'DELETE FROM grade_publication WHERE id=$1',
        publishedId,
        /permission denied/,
      ],
    ] as const) {
      await expect(asRuntimeRole(statement, [id])).rejects.toThrow(message);
    }
  }, 240000);

  it('requires MFA, session CSRF, the exact origin and strict bounded input', async () => {
    await publishFirstResult();
    const gradeId = await gradeIdFor();
    const body = proposal(gradeId);

    const noCsrf = await instructor.browser
      .post('/api/amendments')
      .set('origin', origin)
      .send(body);
    expect(noCsrf.status).toBe(403);
    const csrf = (await instructor.browser.get('/api/auth/csrf')).body
      .csrfToken;
    const foreign = await instructor.browser
      .post('/api/amendments')
      .set('origin', 'http://127.0.0.1:9999')
      .set('x-csrf-token', csrf)
      .send(body);
    expect(foreign.status).toBe(403);

    // The student, the assignment, the enrollment, the offering, the denominator,
    // the requester and the status are not fields: they are read from the
    // container and the session, so sending one is refused rather than ignored.
    for (const extra of [
      { personId: student.personId },
      { studentPersonId: student.personId },
      { enrollmentId },
      { assignmentId },
      { offeringId },
      { maximumScore: 100 },
      { status: 'APPROVED' },
      { requestedBy: instructor.userId },
      { expiresAt: new Date(Date.now() + 60_000).toISOString() },
      { revision: 2 },
    ])
      expect(
        (await instructor.post('/api/amendments', { ...body, ...extra }))
          .status,
      ).toBe(400);
    for (const missing of [
      'gradeId',
      'expectedRevision',
      'attemptId',
      'proposedScore',
      'reason',
    ]) {
      const partial: Record<string, unknown> = { ...body };
      delete partial[missing];
      expect((await instructor.post('/api/amendments', partial)).status).toBe(
        400,
      );
    }
    for (const bad of [
      { proposedScore: -1 },
      { proposedScore: 10_001 },
      { proposedScore: 1.5 },
      { proposedScore: 'eighty' },
      { expectedRevision: 0 },
      { expectedRevision: 1.5 },
      { reason: 'too short' },
      { reason: 'a'.repeat(1001) },
      { proposedFeedback: 'x'.repeat(4001) },
      { gradeId: 'not-a-uuid' },
      { attemptId: 'not-a-uuid' },
    ])
      expect(
        (await instructor.post('/api/amendments', { ...body, ...bad })).status,
      ).toBe(400);

    // A path identifier is UUID-checked.
    await instructor.browser.get('/api/amendments/not-a-uuid').expect(400);
    await instructor.browser
      .post('/api/amendments/not-a-uuid/decision')
      .set('origin', origin)
      .set('x-csrf-token', csrf)
      .send({ decision: 'APPROVE', expectedVersion: 0 })
      .expect(400);
    // The list query is bounded and carries no other field.
    for (const query of [
      'limit=0',
      'limit=51',
      'gradeId=nope',
      'status=PENDING',
    ])
      await instructor.browser.get(`/api/amendments?${query}`).expect(400);

    // The decision body has no payload field: changing the attempt, the score,
    // the feedback or the reason is a new request, never an edit of this one.
    const proposed = await requestAmendment(instructor, body);
    expect(proposed.status).toBe(201);
    const id = proposed.body.item.id;
    for (const extra of [
      { proposedScore: 99 },
      { proposedFeedback: 'changed' },
      { attemptId: secondAttemptAt(attemptId) },
      { reason: 'a different reason entirely' },
      { expectedRevision: 2 },
    ])
      expect(
        (
          await coordinator.post(`/api/amendments/${id}/decision`, {
            decision: 'APPROVE',
            expectedVersion: 0,
            ...extra,
          })
        ).status,
      ).toBe(400);
    for (const decision of ['approve', 'APPROVED', 'AMEND', null])
      expect(
        (
          await coordinator.post(`/api/amendments/${id}/decision`, {
            decision,
            expectedVersion: 0,
          })
        ).status,
      ).toBe(400);
    expect((await amendmentRows(admin, assignmentId))[0]!.status).toBe(
      'PENDING',
    );

    // A foreign or unknown request is a uniform denial for a reader too.
    expect((await student.browser.get(`/api/amendments/${id}`)).status).toBe(
      403,
    );
    // A student may read nothing: no request is theirs and they hold no
    // reviewing authority.
    const studentList = await student.browser.get('/api/amendments');
    expect(studentList.status).toBe(200);
    expect((studentList.body as AmendmentList).items).toEqual([]);

    // An unauthenticated caller never reaches a controller.
    const anonymous = request(runtime.application.getHttpServer());
    await anonymous.get('/api/amendments').expect(403);
    await anonymous
      .post('/api/amendments')
      .set('origin', origin)
      .send(body)
      .expect(403);
    await anonymous
      .post(`/api/amendments/${id}/decision`)
      .set('origin', origin)
      .send({ decision: 'APPROVE', expectedVersion: 0 })
      .expect(403);

    // None of the refusals above recorded a decision or a revision.
    expect(await publicationRows(admin, assignmentId)).toHaveLength(1);
    expect((await amendmentRows(admin, assignmentId))[0]!.version).toBe(0);
  }, 240000);

  it('refuses a second live request for one revision and exposes the state on the marking surface', async () => {
    await publishFirstResult();
    const gradeId = await gradeIdFor();
    const proposed = await requestAmendment(instructor, proposal(gradeId));
    expect(proposed.status).toBe(201);

    const { student: row } = await rowFor(instructor, student.personId);
    expect(row!.amendments).toMatchObject({
      gradeId,
      latestRevision: 1,
      canRequest: true,
      // An instructor holds the request action, not the decision actions.
      canApprove: false,
      canReject: false,
    });
    expect(row!.amendments.items[0]).toMatchObject({
      id: proposed.body.item.id,
      status: 'PENDING',
      requestedByMe: true,
      canApprove: false,
    });
    expect(row!.results.map((entry) => entry.revision)).toEqual([1]);
    expect(row!.publication.publishedAt).not.toBeNull();
    const beforeDraftVersion = row!.draft!.version;

    // Approving through the decision route moves the surface, the student's view
    // and the container together.
    expect(
      (await decide(coordinator, proposed.body.item.id, 'APPROVE', 0)).status,
    ).toBe(201);
    const { student: after } = await rowFor(instructor, student.personId);
    expect(after!.amendments).toMatchObject({
      latestRevision: 2,
      canRequest: true,
    });
    expect(after!.results.map((entry) => entry.revision)).toEqual([1, 2]);
    expect(after!.results[1]!.amended).toBe(true);
    expect(after!.results[0]!.amended).toBe(false);
    // The draft is untouched by a correction to the published value.
    expect(after!.draft!.version).toBe(beforeDraftVersion);

    // Stored history is exactly the two revisions, never an in-place rewrite.
    const stored = await amendmentRows(admin, assignmentId);
    expect(stored[0]).toMatchObject({
      status: 'APPROVED',
      expectedRevision: 1,
      resultingRevision: 2,
      proposedScore: 85,
      decidedBy: coordinator.userId,
    });
    expect(stored[0]!.decidedAt).not.toBeNull();
  }, 240000);

  it('keeps a seeded draft without a confirmed result out of the amendment flow', async () => {
    // A container with a draft but no published revision has nothing a correction
    // could replace; the surface says so and a proposal names no valid target.
    const siblingEnrollment = await enroll(student, siblingOfferingId);
    const siblingAssignment = await seedAssignment(admin, {
      offeringId: siblingOfferingId,
      createdBy: instructor.userId,
      dueAt: pastDue,
      maxScore: 100,
    });
    await staff(instructor, siblingOfferingId, 'instructor', [
      'grade.draft',
      'grade.read',
      'amendment.request',
    ]);
    const siblingAttempt = await cleanAttempt(
      student,
      siblingEnrollment,
      siblingOfferingId,
      siblingAssignment,
    );
    const seeded = await seedGradeDraft(admin, {
      assignmentId: siblingAssignment,
      enrollmentId: siblingEnrollment,
      offeringId: siblingOfferingId,
      personId: student.personId,
      attemptId: siblingAttempt,
      createdBy: instructor.userId,
      score: 61,
      feedback: 'Authored but not signed off.',
    });

    const refused = await requestAmendment(instructor, {
      gradeId: seeded.gradeId,
      expectedRevision: 1,
      attemptId: siblingAttempt,
      proposedScore: 70,
      proposedFeedback: 'A correction with nothing to correct.',
      reason,
    });
    expect(refused.status).toBe(409);
    expectOpaqueRefusal(refused);

    const { student: row } = await rowFor(
      instructor,
      student.personId,
      siblingAssignment,
    );
    expect(row!.amendments).toMatchObject({
      gradeId: seeded.gradeId,
      latestRevision: null,
      canRequest: true,
      items: [],
    });
    expect(await publicationRows(admin, siblingAssignment)).toEqual([]);
  }, 240000);

  /** A distinct attempt identity, used only to prove a substitution is refused. */
  function secondAttemptAt(publishedAttempt: string) {
    return publishedAttempt === attemptId ? otherAttemptId : attemptId;
  }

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
});
