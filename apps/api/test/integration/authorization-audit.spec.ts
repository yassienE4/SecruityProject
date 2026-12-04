import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import request from 'supertest';
import { generateSync } from 'otplib';
import { previousTotpEpoch } from '../helpers/totp';
import { approveConfirmedDraft } from '../helpers/publications';
import { createApplication } from '../../src/create-app';
import { DatabaseService } from '../../src/database.service';
import { readApiEnvironment, readEnvironment } from '../../src/environment';
import { tokenDigest } from '../../src/invitation-crypto';
import { privilegePermissionKind } from '../../src/privilege-policy';
import { persistRoleGrant } from '../../src/role-grant';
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
import {
  seedPrivateFileGrant,
  seedRelationship,
  syntheticPdf,
} from '../helpers/private-files';
import {
  backdateReceipt,
  seedAttempt,
  seedReceipt,
} from '../helpers/submissions';
import { sweepPrivateFiles } from '../../src/private-file-janitor';
import { privateFilesGuard } from '../../src/private-file-store';
import { existsSync } from 'node:fs';
import { sweepRetention } from '../../src/retention';
import {
  seedPrivilegedRole,
  seedRecoveryAuthority,
  seedSupportOfficer,
} from '../helpers/recovery';

const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';
const pastDue = new Date('2026-10-01T23:59:00.000Z');
const timelyReceipt = new Date('2026-09-20T10:00:00.000Z');

/**
 * Adversarial authorization audit, 2026-11-17.
 *
 * Every test states the behaviour the specification requires; all 22 failed when
 * they were written and were fixed under #44. Each one performs the whole
 * attack first and asserts once at the end, so the Jest diff shows what an
 * attacker actually received. Synthetic data and the disposable database only.
 */
describe('authorization audit regressions', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let university: string;
  let department: string;
  let term: string;

  type Actor = Awaited<ReturnType<typeof actor>>;

  beforeAll(async () => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable database required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    runtime = await createApplication();
    university =
      (await admin.query("SELECT id FROM org_unit WHERE kind='UNIVERSITY'"))
        .rows[0]?.id ??
      (await seedOrgUnit(admin, {
        kind: 'UNIVERSITY',
        code: 'AUD-UNI',
        name: 'Synthetic University',
      }));
    const faculty = await seedOrgUnit(admin, {
      kind: 'FACULTY',
      parentId: university,
      code: `FAC-AUD-${short()}`,
      name: 'Synthetic Faculty of Audit',
    });
    department = await seedOrgUnit(admin, {
      kind: 'DEPARTMENT',
      parentId: faculty,
      code: `DEP-AUD-${short()}`,
      name: 'Synthetic Department of Audit',
    });
    term = await seedAcademicTerm(admin, {
      code: `T-AUD-${short()}`,
      startsAt: new Date(Date.UTC(2026, 8, 5, 8, 0, 0)),
      endsAt: new Date(Date.UTC(2027, 5, 20, 18, 0, 0)),
    });
  }, 240000);

  // Every actor activates from one address, and 22 cases need more than the 30
  // activations that address may make, so each starts with a fresh budget.
  beforeEach(async () => {
    await admin.query('DELETE FROM identity_attempt');
  });

  afterAll(async () => {
    await admin?.query('DELETE FROM identity_attempt');
    await runtime?.close();
    await admin?.end();
  });

  function short() {
    return randomUUID().slice(0, 8).toUpperCase();
  }

  async function offering() {
    return seedOffering(admin, {
      courseId: await seedCourse(admin, {
        departmentId: department,
        code: `AUD-${short()}`,
      }),
      termId: term,
      orgUnitId: department,
      sectionCode: 'A',
      status: 'OPEN',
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
    const email = `audit-${userId}@example.invalid`;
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
    const secret = enrollment.body.secret as string;
    expect(
      (
        await post('/api/auth/factor', {
          code: generateSync({
            secret,
            // Waits out a near 30-second boundary, which would otherwise make the
            // previous-step code two steps old on arrival and correctly refused.
            epoch: await previousTotpEpoch(),
          }),
          method: 'totp',
        })
      ).status,
    ).toBe(201);
    /** A fresh password + TOTP sign-in, used after a role grant ends sessions. */
    async function login() {
      expect(
        (await post('/api/auth/password', { email, password })).status,
      ).toBe(201);
      expect(
        (
          await post('/api/auth/factor', {
            code: generateSync({ secret }),
            method: 'totp',
          })
        ).status,
      ).toBe(201);
    }
    return { userId, personId, email, browser, post, login };
  }

  /** The production grant path: the same function `/privileges` approval calls. */
  async function productionGrant(
    input: Parameters<typeof persistRoleGrant>[1],
  ) {
    await admin.query(
      'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT (code) DO NOTHING',
      [randomUUID(), input.roleCode],
    );
    await runtime.application
      .get(DatabaseService)
      .$transaction((transaction) => persistRoleGrant(transaction, input));
  }

  async function grant(
    acting: Actor,
    offeringId: string,
    role: string,
    actions: readonly string[],
  ) {
    for (const action of actions)
      await seedPrivateFileGrant(admin, {
        userId: acting.userId,
        role,
        action,
        resourceKind: privilegePermissionKind(action),
        offeringId,
        organizationId: department,
      });
  }

  async function teach(
    acting: Actor,
    offeringId: string,
    role: 'instructor' | 'teaching_assistant' | 'course_coordinator',
    actions: readonly string[],
    changedBy: Actor,
  ) {
    await seedTeachingDuty(admin, {
      userId: acting.userId,
      personId: acting.personId,
      offeringId,
      duty:
        role === 'course_coordinator'
          ? 'COORDINATOR'
          : role === 'teaching_assistant'
            ? 'TEACHING_ASSISTANT'
            : 'INSTRUCTOR',
      changedBy: changedBy.userId,
    });
    await grant(acting, offeringId, role, actions);
  }

  async function enroll(acting: Actor, offeringId: string, changedBy: Actor) {
    const id = await seedEnrollment(admin, {
      userId: acting.userId,
      personId: acting.personId,
      offeringId,
      changedBy: changedBy.userId,
    });
    await grant(acting, offeringId, 'student', [
      'attempt.upload',
      'attempt.read',
      'assignment.read',
      'submission.download',
      'grade.read',
      'learning.read',
    ]);
    return id;
  }

  /** A clean submission receipt whose real bytes exist in the private store. */
  async function submittedWork(
    owner: Actor,
    enrollmentId: string,
    offeringId: string,
    assignmentId: string,
    marker: string,
  ) {
    const bytes = Buffer.alloc(128, 0x20);
    bytes.write(`%PDF-1.4 ${marker}`);
    const storageKey = randomBytes(24).toString('hex');
    const root = readEnvironment().AEGIS_PRIVATE_FILES_DIR!;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(join(root, storageKey), bytes, { mode: 0o600 });
    const fileId = await seedReceipt(admin, {
      offeringId,
      ownerPersonId: owner.personId,
      state: 'CLEAN',
      receivedAt: timelyReceipt,
      marker,
      storageKey,
      contentSha256: createHash('sha256').update(bytes).digest('hex'),
    });
    const attemptId = await seedAttempt(admin, {
      assignmentId,
      enrollmentId,
      offeringId,
      personId: owner.personId,
      privateFileId: fileId,
      createdBy: owner.userId,
    });
    return { fileId, attemptId, bytes };
  }

  it('F1: a student cannot end another account’s sessions', async () => {
    const victim = await actor('Synthetic sign-out victim');
    const student = await actor('Synthetic sign-out attacker');
    // Exactly what `scripts/demo-academics.ts` does for every demo student.
    await productionGrant({
      id: randomUUID(),
      userId: student.userId,
      roleCode: 'student',
      scopeType: 'SELF',
      scopeId: '',
      actorId: null,
      bootstrap: 'synthetic-demo',
    });
    await student.login();

    const before = (await victim.browser.get('/api/auth/session')).body.status;
    const attack = await student.post(
      '/api/accounts/sessions/revoke-all/target',
      { accountEmail: victim.email },
    );
    const unknown = await student.post(
      '/api/accounts/sessions/revoke-all/target',
      { accountEmail: `nobody-${short()}@example.invalid` },
    );
    const after = (await victim.browser.get('/api/auth/session')).body.status;

    expect({
      before,
      attackStatus: attack.status,
      unknownAccountStatus: unknown.status,
      after,
    }).toEqual({
      before: 'authenticated',
      attackStatus: 403,
      unknownAccountStatus: 403,
      after: 'authenticated',
    });
  }, 120000);

  it('F2: an offering-scoped security officer cannot suspend an account outside that scope', async () => {
    const approver = await actor('Synthetic audit approver');
    const officer = await actor('Synthetic offering-scoped officer');
    const outsider = await actor('Synthetic unrelated account');
    const offeringId = await offering();
    await productionGrant({
      id: randomUUID(),
      userId: officer.userId,
      roleCode: 'security_officer',
      scopeType: 'OFFERING',
      scopeId: offeringId,
      actorId: approver.userId,
    });
    await officer.login();

    const attack = await officer.post('/api/accounts/lifecycle/suspend', {
      accountEmail: outsider.email,
      reason: 'SECURITY_INCIDENT',
      expectedStatus: 'ACTIVE',
    });
    const status = (
      await admin.query('SELECT status FROM user_account WHERE id=$1', [
        outsider.userId,
      ])
    ).rows[0].status;

    expect({ attackStatus: attack.status, outsiderStatus: status }).toEqual({
      attackStatus: 403,
      outsiderStatus: 'ACTIVE',
    });
  }, 120000);

  it('F3: a content officer cannot republish a student’s submission as a course material', async () => {
    const instructor = await actor('Synthetic material instructor');
    const officer = await actor('Synthetic content officer');
    const author = await actor('Synthetic submitting student');
    const classmate = await actor('Synthetic classmate');
    const offeringId = await offering();
    const assignmentId = await seedAssignment(admin, {
      offeringId,
      createdBy: instructor.userId,
      dueAt: pastDue,
    });
    const authorEnrollment = await enroll(author, offeringId, instructor);
    await enroll(classmate, offeringId, instructor);
    const work = await submittedWork(
      author,
      authorEnrollment,
      offeringId,
      assignmentId,
      'confidential-coursework',
    );
    // The catalog gives a content officer material authoring and *no*
    // `submission.download`: "Approved materials in assigned offerings; no
    // student work".
    await seedRelationship(admin, {
      personId: officer.personId,
      offeringId,
      kind: 'CONTENT',
    });
    await grant(officer, offeringId, 'content_officer', [
      'material.create',
      'material.edit',
      'material.publish',
    ]);

    const direct = await officer.browser.get(
      `/api/private-files/${work.fileId}/download`,
    );
    const created = await officer.post('/api/materials', {
      offeringId,
      fileId: work.fileId,
      title: 'Synthetic republished coursework',
    });
    const published = created.body.id
      ? await officer.post(`/api/materials/${created.body.id}/publish`, {
          expectedVersion: created.body.version,
        })
      : { status: null };
    const leaked = created.body.id
      ? await classmate.browser
          .get(`/api/materials/${created.body.id}/download`)
          .buffer(true)
          .parse((response, done) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('end', () => done(null, Buffer.concat(chunks)));
          })
      : { status: null, body: Buffer.alloc(0) };

    expect({
      officerDirectDownload: direct.status,
      createStatus: created.status,
      publishStatus: published.status,
      classmateDownload: leaked.status,
      classmateReceivedTheSubmission:
        Buffer.isBuffer(leaked.body) && leaked.body.equals(work.bytes),
    }).toEqual({
      officerDirectDownload: 403,
      createStatus: 403,
      publishStatus: null,
      classmateDownload: null,
      classmateReceivedTheSubmission: false,
    });
  }, 120000);

  it('F4: a teaching assistant who is enrolled cannot move their own extension deadline', async () => {
    const instructor = await actor('Synthetic extension instructor');
    const assistant = await actor('Synthetic enrolled assistant');
    const offeringId = await offering();
    const assignmentId = await seedAssignment(admin, {
      offeringId,
      createdBy: instructor.userId,
      dueAt: new Date('2027-01-15T23:59:00.000Z'),
    });
    await teach(
      instructor,
      offeringId,
      'instructor',
      ['extension.record', 'extension.read'],
      instructor,
    );
    await teach(
      assistant,
      offeringId,
      'teaching_assistant',
      ['extension.record', 'extension.read'],
      instructor,
    );
    const ownEnrollment = await enroll(assistant, offeringId, instructor);

    // Control: the service already refuses recording one's own extension.
    const selfRecord = await assistant.post(
      `/api/assignments/${assignmentId}/extensions`,
      {
        enrollmentId: ownEnrollment,
        newDueAt: '2027-02-01T23:59:00.000Z',
        reason: 'Synthetic self-service attempt.',
      },
    );
    const recorded = await instructor.post(
      `/api/assignments/${assignmentId}/extensions`,
      {
        enrollmentId: ownEnrollment,
        newDueAt: '2027-01-20T23:59:00.000Z',
        reason: 'Synthetic five-day extension.',
      },
    );
    expect(recorded.status).toBe(201);
    const selfUpdate = await assistant.post(
      `/api/assignments/${assignmentId}/extensions/${recorded.body.id}/update`,
      {
        newDueAt: '2027-12-31T23:59:00.000Z',
        reason: 'Synthetic self-granted year.',
        expectedVersion: recorded.body.version,
      },
    );
    const stored = (
      await admin.query('SELECT new_due_at FROM extension WHERE id=$1', [
        recorded.body.id,
      ])
    ).rows[0].new_due_at as Date;

    expect({
      selfRecord: selfRecord.status,
      selfUpdate: selfUpdate.status,
      storedDeadline: stored.toISOString(),
    }).toEqual({
      selfRecord: 403,
      selfUpdate: 403,
      storedDeadline: '2027-01-20T23:59:00.000Z',
    });
  }, 120000);

  describe('grade surfaces', () => {
    let instructor: Actor;
    let assistant: Actor;
    let student: Actor;
    let offeringId: string;
    let assignmentId: string;
    let enrollmentId: string;

    beforeAll(async () => {
      instructor = await actor('Synthetic grading instructor');
      assistant = await actor('Synthetic grading assistant');
      student = await actor('Synthetic graded student');
      offeringId = await offering();
      assignmentId = await seedAssignment(admin, {
        offeringId,
        createdBy: instructor.userId,
        dueAt: pastDue,
        maxScore: 100,
      });
      enrollmentId = await enroll(student, offeringId, instructor);
      await submittedWork(
        student,
        enrollmentId,
        offeringId,
        assignmentId,
        'graded',
      );
      await teach(
        instructor,
        offeringId,
        'instructor',
        ['grade.draft', 'grade.read', 'grade.publish', 'amendment.request'],
        instructor,
      );
      await teach(
        assistant,
        offeringId,
        'teaching_assistant',
        ['grade.draft', 'grade.read'],
        instructor,
      );
    }, 240000);

    async function row(acting: Actor) {
      const body = (
        await acting.browser.get(
          `/api/grades/assignments?assignmentId=${assignmentId}`,
        )
      ).body;
      const item = body.items[0];
      return { item, student: item.students[0] };
    }

    it('F5: a marker whose grade.draft grant was revoked cannot keep rewriting a draft with grade.read alone', async () => {
      const { item, student: view } = await row(assistant);
      const created = await assistant.post('/api/grades/drafts', {
        assignmentId,
        enrollmentId,
        attemptId: view.eligibleAttemptId,
        score: 40,
        feedback: 'Synthetic first pass.',
        expectedEligibilityVersion: item.eligibilityVersion,
        expectedMaximumScore: item.maxScore,
      });
      expect(created.status).toBe(201);
      await admin.query(
        `UPDATE permission_grant SET revoked_at = clock_timestamp()
         WHERE action = 'grade.draft' AND assignment_id IN
           (SELECT id FROM role_assignment WHERE user_id = $1)`,
        [assistant.userId],
      );
      // Control: creating a draft is now refused, so the grant really is gone.
      const createAgain = await assistant.post('/api/grades/drafts', {
        assignmentId,
        enrollmentId,
        attemptId: view.eligibleAttemptId,
        score: 41,
        feedback: '',
        expectedEligibilityVersion: item.eligibilityVersion,
        expectedMaximumScore: item.maxScore,
      });
      const updated = await assistant.post(
        `/api/grades/drafts/${created.body.id}/update`,
        {
          score: 100,
          expectedEligibilityVersion: item.eligibilityVersion,
          expectedMaximumScore: item.maxScore,
          expectedVersion: created.body.version,
        },
      );
      const stored = (
        await admin.query('SELECT score FROM grade_draft WHERE id=$1', [
          created.body.id,
        ])
      ).rows[0].score;

      expect({
        createAfterRevocation: createAgain.status,
        updateAfterRevocation: updated.status,
        storedScore: stored,
      }).toEqual({
        createAfterRevocation: 403,
        updateAfterRevocation: 403,
        storedScore: 40,
      });
    }, 120000);

    it('F6: an instructor who loses the teaching duty can no longer read the amendment they filed', async () => {
      // Publish through the real routes, then file a correction.
      let current = await row(instructor);
      const draftId = current.student.draft.id as string;
      const confirmed = await instructor.post(
        `/api/grades/drafts/${draftId}/confirm`,
        {
          expectedEligibilityVersion: current.item.eligibilityVersion,
          expectedMaximumScore: current.item.maxScore,
          expectedVersion: current.student.draft.version,
        },
      );
      expect(confirmed.status).toBe(201);
      await approveConfirmedDraft(admin, { draftId });
      current = await row(instructor);
      const published = await instructor.post(
        `/api/grades/drafts/${draftId}/publish`,
        {
          expectedEligibilityVersion: current.item.eligibilityVersion,
          expectedMaximumScore: current.item.maxScore,
          expectedVersion: current.student.draft.version,
        },
      );
      expect(published.status).toBe(201);
      current = await row(instructor);
      const filed = await instructor.post('/api/amendments', {
        gradeId: current.student.amendments.gradeId,
        expectedRevision: 1,
        attemptId: current.student.eligibleAttemptId,
        proposedScore: 12,
        proposedFeedback: 'Synthetic confidential feedback.',
        reason: 'Synthetic confidential reason for the correction.',
      });
      expect(filed.status).toBe(201);

      // The duty and the role are both ended, as a registrar and a security
      // officer would end them.
      await admin.query(
        'UPDATE teaching_assignment SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
        [instructor.userId],
      );
      await admin.query(
        'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
        [instructor.userId],
      );
      // Control: the marking surface is gone on the very next request.
      const marking = await instructor.browser.get(
        `/api/grades/assignments/${assignmentId}`,
      );
      const detail = await instructor.browser.get(
        `/api/amendments/${filed.body.item.id}`,
      );
      const list = await instructor.browser.get('/api/amendments');

      expect({
        markingAfterRevocation: marking.status,
        amendmentDetailAfterRevocation: detail.status,
        disclosedFeedback: detail.body?.item?.proposedFeedback ?? null,
        disclosedStudent: detail.body?.item?.personId ?? null,
        listedAfterRevocation: (list.body?.items ?? []).length,
      }).toEqual({
        markingAfterRevocation: 403,
        amendmentDetailAfterRevocation: 403,
        disclosedFeedback: null,
        disclosedStudent: null,
        listedAfterRevocation: 0,
      });
    }, 120000);
  });

  it('F7: a teaching assistant enrolled in the offering cannot list classmates’ submission receipts', async () => {
    const instructor = await actor('Synthetic receipts instructor');
    const assistant = await actor('Synthetic enrolled receipts assistant');
    const classmate = await actor('Synthetic receipts classmate');
    const offeringId = await offering();
    const assignmentId = await seedAssignment(admin, {
      offeringId,
      createdBy: instructor.userId,
      dueAt: pastDue,
    });
    const classmateEnrollment = await enroll(classmate, offeringId, instructor);
    const work = await submittedWork(
      classmate,
      classmateEnrollment,
      offeringId,
      assignmentId,
      'classmate-work',
    );
    await teach(
      assistant,
      offeringId,
      'teaching_assistant',
      ['submission.download', 'marking.read'],
      instructor,
    );
    await enroll(assistant, offeringId, instructor);

    // Controls: both conflict-aware surfaces already refuse this person.
    const inspection = await assistant.browser.get(
      `/api/submissions/marking?offeringId=${offeringId}`,
    );
    const bytes = await assistant.browser.get(
      `/api/private-files/${work.fileId}/download`,
    );
    const list = await assistant.browser.get('/api/private-files');
    const detail = await assistant.browser.get(
      `/api/private-files/${work.fileId}`,
    );

    expect({
      inspectionItems: inspection.body.items.length,
      bytes: bytes.status,
      listedClassmateReceipts: (
        list.body.items as { id: string; originalFilename: string }[]
      )
        .filter((item) => item.id === work.fileId)
        .map((item) => item.originalFilename),
      detail: detail.status,
    }).toEqual({
      inspectionItems: 0,
      bytes: 403,
      listedClassmateReceipts: [],
      detail: 403,
    });
  }, 120000);

  /** An unauthenticated browser: somebody who holds only what they type. */
  function stranger() {
    const browser = request.agent(runtime.application.getHttpServer());
    async function post(path: string, body: object) {
      const csrf = (await browser.get('/api/auth/csrf')).body.csrfToken;
      return browser
        .post(path)
        .set('origin', origin)
        .set('x-csrf-token', csrf)
        .send(body);
    }
    return { browser, post };
  }

  it('F8: the pre-recovery password alone cannot enroll a new factor while an account is in recovery hold', async () => {
    const support = await actor('Synthetic support officer');
    const victim = await actor('Synthetic recovering account');
    await seedSupportOfficer(admin, {
      userId: support.userId,
      actions: ['recovery.record', 'recovery.read'],
    });
    const recorded = await support.post('/api/recovery/requests', {
      accountEmail: victim.email,
      verificationMethod: 'TELEPHONE_CALLBACK',
      channel: 'UNIVERSITY_EMAIL',
    });
    expect(recorded.status).toBe(201);
    const held = (
      await admin.query('SELECT status FROM user_account WHERE id=$1', [
        victim.userId,
      ])
    ).rows[0].status;

    // The attacker knows the old password (the factor MFA exists to back up)
    // and never sees the recovery link that was mailed to the real owner.
    const attacker = stranger();
    const passwordStep = await attacker.post('/api/auth/password', {
      email: victim.email,
      password,
    });
    const enrollment = await attacker.post('/api/auth/enrollment', {});
    const factor = enrollment.body?.secret
      ? await attacker.post('/api/auth/factor', {
          code: generateSync({ secret: enrollment.body.secret }),
          method: 'totp',
        })
      : { status: null };
    const session = (await attacker.browser.get('/api/auth/session')).body
      .status;
    const unusedLinks = (
      await admin.query(
        "SELECT count(*)::int AS total FROM action_token WHERE user_id=$1 AND purpose='ASSISTED_RECOVERY' AND consumed_at IS NULL",
        [victim.userId],
      )
    ).rows[0].total;
    const finalStatus = (
      await admin.query('SELECT status FROM user_account WHERE id=$1', [
        victim.userId,
      ])
    ).rows[0].status;

    expect({
      statusAfterRecord: held,
      oldPasswordAccepted: passwordStep.status,
      attackerEnrolledFactor: factor.status,
      attackerSession: session,
      recoveryLinkStillUnused: unusedLinks,
      finalStatus,
    }).toEqual({
      statusAfterRecord: 'RECOVERY_HOLD',
      oldPasswordAccepted: 403,
      attackerEnrolledFactor: null,
      attackerSession: 'anonymous',
      recoveryLinkStillUnused: 1,
      finalStatus: 'RECOVERY_HOLD',
    });
  }, 120000);

  it('F9: approving a recovery recorded before a suspension does not lift the suspension', async () => {
    const support = await actor('Synthetic recording officer');
    const security = await actor('Synthetic containing officer');
    const authority = await actor('Synthetic recovery authority');
    const target = await actor('Synthetic privileged target');
    await seedSupportOfficer(admin, {
      userId: support.userId,
      actions: ['recovery.record', 'recovery.read'],
    });
    await seedSupportOfficer(admin, {
      userId: security.userId,
      actions: ['account.suspend'],
    });
    await seedRecoveryAuthority(admin, { userId: authority.userId });
    await seedPrivilegedRole(admin, { userId: target.userId });

    const recorded = await support.post('/api/recovery/requests', {
      accountEmail: target.email,
      verificationMethod: 'TELEPHONE_CALLBACK',
      channel: 'UNIVERSITY_EMAIL',
    });
    expect(recorded.status).toBe(201);
    expect(recorded.body.status).toBe('PENDING_APPROVAL');
    const suspended = await security.post('/api/accounts/lifecycle/suspend', {
      accountEmail: target.email,
      reason: 'SECURITY_INCIDENT',
      expectedStatus: 'ACTIVE',
    });
    expect(suspended.status).toBe(201);
    const approved = await authority.post(
      `/api/recovery/requests/${recorded.body.id}/decision`,
      {
        decision: 'APPROVE',
        expectedVersion: recorded.body.version,
        expectedStatus: 'PENDING_APPROVAL',
      },
    );
    const state = (
      await admin.query('SELECT status FROM user_account WHERE id=$1', [
        target.userId,
      ])
    ).rows[0].status;
    const liveLinks = (
      await admin.query(
        "SELECT count(*)::int AS total FROM action_token WHERE user_id=$1 AND purpose='ASSISTED_RECOVERY' AND consumed_at IS NULL AND expires_at > now()",
        [target.userId],
      )
    ).rows[0].total;

    expect({
      approval: approved.status,
      accountStatus: state,
      liveRecoveryLinks: liveLinks,
    }).toEqual({
      approval: 409,
      accountStatus: 'SUSPENDED',
      liveRecoveryLinks: 0,
    });
  }, 120000);

  it('F10: a person assigned only as a teaching assistant in an offering cannot sign off grades there through a wider instructor role', async () => {
    const lead = await actor('Synthetic lead instructor');
    const assistant = await actor('Synthetic assistant with a wider role');
    const student = await actor('Synthetic duty-blind student');
    const offeringId = await offering();
    const assignmentId = await seedAssignment(admin, {
      offeringId,
      createdBy: lead.userId,
      dueAt: pastDue,
      maxScore: 100,
    });
    const enrollmentId = await enroll(student, offeringId, lead);
    await submittedWork(
      student,
      enrollmentId,
      offeringId,
      assignmentId,
      'duty-blind',
    );
    // The only duty this person has in this offering is TEACHING_ASSISTANT.
    await teach(
      assistant,
      offeringId,
      'teaching_assistant',
      ['grade.draft', 'grade.read'],
      lead,
    );
    // Separately, they hold an instructor role across the department (they
    // teach a different module there). No instructor duty exists here.
    for (const action of ['grade.draft', 'grade.read', 'grade.publish'])
      await seedPrivateFileGrant(admin, {
        userId: assistant.userId,
        role: 'instructor',
        action,
        resourceKind: 'grade',
        offeringId,
        organizationId: department,
        scope: 'ORG_UNIT',
      });
    const duties = (
      await admin.query(
        'SELECT duty FROM teaching_assignment WHERE user_id=$1 AND offering_id=$2 AND revoked_at IS NULL',
        [assistant.userId, offeringId],
      )
    ).rows.map((entry: { duty: string }) => entry.duty);

    const read = async () => {
      const body = (
        await assistant.browser.get(
          `/api/grades/assignments?assignmentId=${assignmentId}`,
        )
      ).body;
      return { item: body.items[0], student: body.items[0].students[0] };
    };
    let view = await read();
    const created = await assistant.post('/api/grades/drafts', {
      assignmentId,
      enrollmentId,
      attemptId: view.student.eligibleAttemptId,
      score: 99,
      feedback: 'Synthetic.',
      expectedEligibilityVersion: view.item.eligibilityVersion,
      expectedMaximumScore: view.item.maxScore,
    });
    expect(created.status).toBe(201);
    view = await read();
    const confirmed = await assistant.post(
      `/api/grades/drafts/${created.body.id}/confirm`,
      {
        expectedEligibilityVersion: view.item.eligibilityVersion,
        expectedMaximumScore: view.item.maxScore,
        expectedVersion: view.student.draft.version,
      },
    );
    view = await read();
    const published = await assistant.post(
      `/api/grades/drafts/${created.body.id}/publish`,
      {
        expectedEligibilityVersion: view.item.eligibilityVersion,
        expectedMaximumScore: view.item.maxScore,
        expectedVersion: view.student.draft.version,
      },
    );

    expect({
      dutiesInOffering: duties,
      confirm: confirmed.status,
      publish: published.status,
    }).toEqual({
      dutiesInOffering: ['TEACHING_ASSISTANT'],
      confirm: 403,
      publish: 403,
    });
  }, 120000);

  it('F11: publishing one student’s result does not strand every other student of the assignment', async () => {
    const instructor = await actor('Synthetic early publisher');
    const first = await actor('Synthetic first graded student');
    const extended = await actor('Synthetic student with an extension');
    const waiting = await actor('Synthetic student awaiting a grade');
    const offeringId = await offering();
    const assignmentId = await seedAssignment(admin, {
      offeringId,
      createdBy: instructor.userId,
      dueAt: pastDue,
      maxScore: 100,
    });
    await teach(
      instructor,
      offeringId,
      'instructor',
      ['grade.draft', 'grade.read', 'grade.publish'],
      instructor,
    );
    const firstEnrollment = await enroll(first, offeringId, instructor);
    const extendedEnrollment = await enroll(extended, offeringId, instructor);
    const waitingEnrollment = await enroll(waiting, offeringId, instructor);
    await submittedWork(first, firstEnrollment, offeringId, assignmentId, 'a');
    await submittedWork(
      waiting,
      waitingEnrollment,
      offeringId,
      assignmentId,
      'c',
    );
    // A recorded extension that is still open today.
    await admin.query(
      `INSERT INTO extension(id,assignment_id,enrollment_id,offering_id,person_id,
         new_due_at,reason,created_by,changed_by)
       VALUES ($1,$2,$3,$4,$5,$6,'Synthetic approved extension.',$7,$7)`,
      [
        randomUUID(),
        assignmentId,
        extendedEnrollment,
        offeringId,
        extended.personId,
        new Date('2027-03-01T23:59:00.000Z'),
        instructor.userId,
      ],
    );

    const read = async (personId: string) => {
      const body = (
        await instructor.browser.get(
          `/api/grades/assignments?assignmentId=${assignmentId}`,
        )
      ).body;
      const item = body.items[0];
      return {
        item,
        student: item.students.find(
          (entry: { personId: string }) => entry.personId === personId,
        ),
      };
    };
    let view = await read(first.personId);
    const draft = await instructor.post('/api/grades/drafts', {
      assignmentId,
      enrollmentId: firstEnrollment,
      attemptId: view.student.eligibleAttemptId,
      score: 70,
      feedback: 'Synthetic.',
      expectedEligibilityVersion: view.item.eligibilityVersion,
      expectedMaximumScore: view.item.maxScore,
    });
    expect(draft.status).toBe(201);
    for (const step of ['confirm', 'publish']) {
      // SRS M03-03: the independent approval sits between the two steps.
      if (step === 'publish')
        await approveConfirmedDraft(admin, { draftId: draft.body.id });
      view = await read(first.personId);
      expect(
        (
          await instructor.post(`/api/grades/drafts/${draft.body.id}/${step}`, {
            expectedEligibilityVersion: view.item.eligibilityVersion,
            expectedMaximumScore: view.item.maxScore,
            expectedVersion: view.student.draft.version,
          })
        ).status,
      ).toBe(201);
    }

    // Student C submitted on time and is simply next in the marking pile.
    view = await read(waiting.personId);
    const nextDraft = await instructor.post('/api/grades/drafts', {
      assignmentId,
      enrollmentId: waitingEnrollment,
      attemptId: view.student.eligibleAttemptId,
      score: 80,
      feedback: 'Synthetic.',
      expectedEligibilityVersion: view.item.eligibilityVersion,
      expectedMaximumScore: view.item.maxScore,
    });
    // Student B is still inside their recorded extension.
    const csrf = (await extended.browser.get('/api/auth/csrf')).body.csrfToken;
    const lateButAllowed = await extended.browser
      .post('/api/submissions')
      .set('origin', origin)
      .set('x-csrf-token', csrf)
      .field('assignmentId', assignmentId)
      .field('filename', 'submission.pdf')
      .attach('file', syntheticPdf(), 'submission.pdf');

    expect({
      draftForNextStudent: nextDraft.status,
      submissionInsideExtension: lateButAllowed.status,
    }).toEqual({ draftForNextStudent: 201, submissionInsideExtension: 201 });
  }, 120000);

  it('F12: a malformed notification cursor is a refusal, not a server fault', async () => {
    const anyone = await actor('Synthetic cursor caller');
    const cursor = Buffer.from(`not-a-date|${randomUUID()}`).toString(
      'base64url',
    );
    const response = await anyone.browser.get(
      `/api/security/notifications?cursor=${cursor}`,
    );
    expect([400, 403]).toContain(response.status);
  }, 120000);

  it.each(['0000-01-01T00:00:00.000Z', '2025-02-30T00:00:00.000Z'])(
    'F12: no cursor reaches PostgreSQL with the impossible instant %s',
    async (instant) => {
      const reader = await actor('Synthetic impossible-cursor caller');
      const encode = (text: string) => Buffer.from(text).toString('base64url');
      for (const path of [
        `/api/security/notifications?cursor=${encode(`${instant}|${randomUUID()}`)}`,
        `/api/privacy/retention?cursor=${encode(`${instant}|${randomUUID()}`)}`,
        `/api/materials?after=${encode(`v1|${instant}|${randomUUID()}`)}`,
        `/api/announcements?after=${encode(`v1|${instant}|${randomUUID()}`)}`,
      ])
        expect([400, 403]).toContain((await reader.browser.get(path)).status);
    },
    120000,
  );

  it('F13: one student’s extra upload does not invalidate a classmate’s signed-off grade', async () => {
    const instructor = await actor('Synthetic sign-off instructor');
    const graded = await actor('Synthetic signed-off student');
    const griefer = await actor('Synthetic uploading classmate');
    const offeringId = await offering();
    const assignmentId = await seedAssignment(admin, {
      offeringId,
      createdBy: instructor.userId,
      dueAt: pastDue,
      maxScore: 100,
    });
    await teach(
      instructor,
      offeringId,
      'instructor',
      ['grade.draft', 'grade.read', 'grade.publish'],
      instructor,
    );
    const gradedEnrollment = await enroll(graded, offeringId, instructor);
    await enroll(griefer, offeringId, instructor);
    await submittedWork(
      graded,
      gradedEnrollment,
      offeringId,
      assignmentId,
      'g',
    );

    const read = async () => {
      const body = (
        await instructor.browser.get(
          `/api/grades/assignments?assignmentId=${assignmentId}`,
        )
      ).body;
      const item = body.items[0];
      return {
        item,
        student: item.students.find(
          (entry: { personId: string }) => entry.personId === graded.personId,
        ),
      };
    };
    let view = await read();
    const draft = await instructor.post('/api/grades/drafts', {
      assignmentId,
      enrollmentId: gradedEnrollment,
      attemptId: view.student.eligibleAttemptId,
      score: 70,
      feedback: 'Synthetic.',
      expectedEligibilityVersion: view.item.eligibilityVersion,
      expectedMaximumScore: view.item.maxScore,
    });
    expect(draft.status).toBe(201);
    view = await read();
    expect(
      (
        await instructor.post(`/api/grades/drafts/${draft.body.id}/confirm`, {
          expectedEligibilityVersion: view.item.eligibilityVersion,
          expectedMaximumScore: view.item.maxScore,
          expectedVersion: view.student.draft.version,
        })
      ).status,
    ).toBe(201);
    await approveConfirmedDraft(admin, { draftId: draft.body.id });
    view = await read();
    const readyBefore = view.student.publication.ready;

    // A different student uploads a (late) attempt of their own.
    const csrf = (await griefer.browser.get('/api/auth/csrf')).body.csrfToken;
    const upload = await griefer.browser
      .post('/api/submissions')
      .set('origin', origin)
      .set('x-csrf-token', csrf)
      .field('assignmentId', assignmentId)
      .field('filename', 'late.pdf')
      .attach('file', syntheticPdf(), 'late.pdf');
    expect(upload.status).toBe(201);

    view = await read();
    const published = await instructor.post(
      `/api/grades/drafts/${draft.body.id}/publish`,
      {
        expectedEligibilityVersion: view.item.eligibilityVersion,
        expectedMaximumScore: view.item.maxScore,
        expectedVersion: view.student.draft.version,
      },
    );

    expect({
      readyBeforeClassmateUpload: readyBefore,
      readyAfterClassmateUpload: view.student.publication.ready,
      blockers: view.student.publication.blockers,
      signOffStillStands: view.student.draft.confirmedAt !== null,
      publish: published.status,
    }).toEqual({
      readyBeforeClassmateUpload: true,
      readyAfterClassmateUpload: true,
      blockers: [],
      signOffStillStands: true,
      publish: 201,
    });
  }, 120000);

  it('F14: an unauthenticated stranger cannot lock a known account out of sign-in', async () => {
    const victim = await actor('Synthetic lockout victim');
    const attacker = stranger();
    for (let attempt = 0; attempt < 10; attempt += 1)
      await attacker.post('/api/auth/password', {
        email: victim.email,
        password: `wrong password number ${attempt}`,
      });
    // The real owner, with the correct password, from their own browser.
    const owner = stranger();
    const signIn = await owner.post('/api/auth/password', {
      email: victim.email,
      password,
    });
    expect(signIn.status).toBe(201);
  }, 120000);

  it('F15: a teacher who is enrolled in the offering cannot move the deadline of an assignment they are assessed on', async () => {
    const lead = await actor('Synthetic deadline lead');
    const linked = await actor('Synthetic enrolled teacher');
    const offeringId = await offering();
    const assignmentId = await seedAssignment(admin, {
      offeringId,
      createdBy: lead.userId,
      dueAt: new Date('2027-01-15T23:59:00.000Z'),
    });
    await teach(
      linked,
      offeringId,
      'instructor',
      ['assignment.edit', 'assignment.read'],
      lead,
    );
    await enroll(linked, offeringId, lead);
    const version = (
      await admin.query('SELECT version FROM assignment WHERE id=$1', [
        assignmentId,
      ])
    ).rows[0].version;
    const moved = await linked.post(`/api/assignments/${assignmentId}/update`, {
      dueAt: '2027-06-30T23:59:00.000Z',
      expectedVersion: version,
    });
    const stored = (
      await admin.query('SELECT due_at FROM assignment WHERE id=$1', [
        assignmentId,
      ])
    ).rows[0].due_at as Date;
    expect({ update: moved.status, due: stored.toISOString() }).toEqual({
      update: 403,
      due: '2027-01-15T23:59:00.000Z',
    });
  }, 120000);

  it('F16: an academic manager who is enrolled in the offering cannot remove its instructor', async () => {
    const instructor = await actor('Synthetic removed instructor');
    const manager = await actor('Synthetic enrolled manager');
    const offeringId = await offering();
    const dutyId = await seedTeachingDuty(admin, {
      userId: instructor.userId,
      personId: instructor.personId,
      offeringId,
      duty: 'INSTRUCTOR',
      changedBy: instructor.userId,
    });
    await grant(manager, offeringId, 'academic_manager', [
      'teaching.assign',
      'teaching.revoke',
    ]);
    await enroll(manager, offeringId, instructor);
    const version = (
      await admin.query('SELECT version FROM teaching_assignment WHERE id=$1', [
        dutyId,
      ])
    ).rows[0].version;
    const removed = await manager.post(
      `/api/memberships/offerings/${offeringId}/teaching/${dutyId}/revoke`,
      { expectedVersion: version },
    );
    const live = (
      await admin.query(
        'SELECT revoked_at IS NULL AS live FROM teaching_assignment WHERE id=$1',
        [dutyId],
      )
    ).rows[0].live;
    expect({ revoke: removed.status, instructorStillTeaches: live }).toEqual({
      revoke: 403,
      instructorStillTeaches: true,
    });
  }, 120000);

  it('F17: correct passwords are not refused merely because other sign-ins are in flight', async () => {
    const accounts: Actor[] = [];
    for (let index = 0; index < 5; index += 1)
      accounts.push(await actor(`Synthetic concurrent account ${index}`));
    await admin.query('DELETE FROM identity_attempt');
    const browsers = accounts.map(() => stranger());
    // Fetch the CSRF tokens first so the five password checks really overlap.
    const tokens = await Promise.all(
      browsers.map(
        async (entry) =>
          (await entry.browser.get('/api/auth/csrf')).body.csrfToken as string,
      ),
    );
    const results = await Promise.all(
      browsers.map((entry, index) =>
        entry.browser
          .post('/api/auth/password')
          .set('origin', origin)
          .set('x-csrf-token', tokens[index]!)
          .send({ email: accounts[index]!.email, password }),
      ),
    );
    expect(results.map((response) => response.status)).toEqual([
      201, 201, 201, 201, 201,
    ]);
  }, 120000);

  it('F18: submission-download authority does not expose an unpublished course material', async () => {
    const instructor = await actor('Synthetic material author');
    const assistant = await actor('Synthetic marking assistant');
    const offeringId = await offering();
    await teach(
      instructor,
      offeringId,
      'instructor',
      ['material.create', 'material.edit', 'material.publish'],
      instructor,
    );
    await teach(
      assistant,
      offeringId,
      'teaching_assistant',
      ['submission.download', 'marking.read', 'learning.read'],
      instructor,
    );
    // The author's draft: a clean receipt backing a material that was never
    // published (for instance a model answer held back until after marking).
    const bytes = Buffer.alloc(128, 0x20);
    bytes.write('%PDF-1.4 unpublished-model-answer');
    const storageKey = randomBytes(24).toString('hex');
    const root = readEnvironment().AEGIS_PRIVATE_FILES_DIR!;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(join(root, storageKey), bytes, { mode: 0o600 });
    const fileId = await seedReceipt(admin, {
      offeringId,
      ownerPersonId: instructor.personId,
      state: 'CLEAN',
      marker: 'model-answer',
      storageKey,
      contentSha256: createHash('sha256').update(bytes).digest('hex'),
    });
    const created = await instructor.post('/api/materials', {
      offeringId,
      fileId,
      title: 'Synthetic model answer (draft)',
    });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('DRAFT');

    // Controls: neither material surface shows the draft to the assistant.
    const readerList = await assistant.browser.get('/api/materials');
    const viaMaterial = await assistant.browser.get(
      `/api/materials/${created.body.id}/download`,
    );
    const receipts = await assistant.browser.get('/api/private-files');
    const viaReceipt = await assistant.browser
      .get(`/api/private-files/${fileId}/download`)
      .buffer(true)
      .parse((response, done) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => done(null, Buffer.concat(chunks)));
      });

    expect({
      listedAsMaterial: readerList.body.items.length,
      materialDownload: viaMaterial.status,
      listedAsReceipt: (receipts.body.items as { id: string }[]).some(
        (item) => item.id === fileId,
      ),
      receiptDownload: viaReceipt.status,
      receivedDraftBytes:
        Buffer.isBuffer(viaReceipt.body) && viaReceipt.body.equals(bytes),
    }).toEqual({
      listedAsMaterial: 0,
      materialDownload: 403,
      listedAsReceipt: false,
      receiptDownload: 403,
      receivedDraftBytes: false,
    });
  }, 120000);

  it('F19: one auditor acting alone cannot close an arbitrary account', async () => {
    const auditor = await actor('Synthetic lone auditor');
    const victim = await actor('Synthetic security lead');
    const offeringId = await offering();
    // The catalogued auditor duties; nothing else.
    await grant(auditor, offeringId, 'auditor', [
      'privacy.record',
      'privacy.read',
      'retention.operate',
    ]);
    // The victim is not an evaluator and nobody has asked for anything.
    await grant(victim, offeringId, 'security_officer', ['account.suspend']);

    const backdated = await auditor.post('/api/privacy/profiles/discussion', {
      accountEmail: victim.email,
      finalDiscussionAt: new Date(Date.now() - 40 * 86400000).toISOString(),
    });
    const sweep = await auditor.post('/api/privacy/retention/run', {
      batch: 500,
    });
    const account = (
      await admin.query(
        `SELECT account.status,
           (SELECT count(*)::int FROM role_assignment assignment
            WHERE assignment.user_id = account.id AND assignment.revoked_at IS NULL) AS "liveRoles"
         FROM user_account account WHERE account.id = $1`,
        [victim.userId],
      )
    ).rows[0];
    const reviewers = (
      await admin.query(
        'SELECT count(*)::int AS total FROM privacy_request WHERE subject_user_id=$1',
        [victim.userId],
      )
    ).rows[0].total;

    expect({
      backdatedDiscussion: backdated.status,
      sweep: sweep.status,
      victimStatus: account.status,
      victimLiveRoles: account.liveRoles,
      reviewedRequests: reviewers,
    }).toEqual({
      backdatedDiscussion: 403,
      sweep: 201,
      victimStatus: 'ACTIVE',
      victimLiveRoles: 1,
      reviewedRequests: 0,
    });
  }, 120000);

  it('F20: a scanner outage longer than a day does not erase submitted coursework', async () => {
    const instructor = await actor('Synthetic outage instructor');
    const student = await actor('Synthetic outage student');
    const offeringId = await offering();
    const assignmentId = await seedAssignment(admin, {
      offeringId,
      createdBy: instructor.userId,
      dueAt: new Date('2027-01-15T23:59:00.000Z'),
    });
    const enrollmentId = await enroll(student, offeringId, instructor);
    // A real, on-time submission through HTTP. No scanner runs in this fixture,
    // which is exactly what an outage looks like: the receipt stays PENDING.
    const csrf = (await student.browser.get('/api/auth/csrf')).body.csrfToken;
    const submitted = await student.browser
      .post('/api/submissions')
      .set('origin', origin)
      .set('x-csrf-token', csrf)
      .field('assignmentId', assignmentId)
      .field('filename', 'coursework.pdf')
      .attach('file', syntheticPdf('term coursework'), 'coursework.pdf');
    expect(submitted.status).toBe(201);
    void enrollmentId;
    const stored = (
      await admin.query('SELECT storage_key FROM private_file WHERE id=$1', [
        submitted.body.privateFileId,
      ])
    ).rows[0].storage_key as string;
    const path = join(readEnvironment().AEGIS_PRIVATE_FILES_DIR!, stored);
    const bytesBefore = existsSync(path);

    // Twenty-five hours pass with the scanner still unavailable.
    await backdateReceipt(
      admin,
      submitted.body.privateFileId,
      new Date(Date.now() - 25 * 3600000),
    );
    await sweepPrivateFiles(admin, privateFilesGuard());

    const after = (
      await admin.query(
        'SELECT deleted_at IS NOT NULL AS erased FROM private_file WHERE id=$1',
        [submitted.body.privateFileId],
      )
    ).rows[0].erased;
    expect({
      bytesBefore,
      receiptErased: after,
      bytesStillStored: existsSync(path),
    }).toEqual({
      bytesBefore: true,
      receiptErased: false,
      bytesStillStored: true,
    });
  }, 120000);

  it('F21: anonymous requests do not leave session rows that nothing ever reclaims', async () => {
    const before = (
      await admin.query('SELECT count(*)::int AS total FROM session')
    ).rows[0].total;
    // Twenty-five strangers who never sign in, each asking only for a CSRF token.
    for (let index = 0; index < 25; index += 1)
      await request(runtime.application.getHttpServer()).get('/api/auth/csrf');
    const created =
      (await admin.query('SELECT count(*)::int AS total FROM session')).rows[0]
        .total - before;
    // A month passes: every one of those sessions is long expired.
    await admin.query(
      "UPDATE session SET expire = clock_timestamp() - interval '30 days'",
    );
    await sweepRetention(admin, {});
    const remaining = (
      await admin.query(
        'SELECT count(*)::int AS total FROM session WHERE expire < clock_timestamp()',
      )
    ).rows[0].total;
    expect({
      rowsPerAnonymousVisit: created / 25,
      expiredRowsAfterSweep: remaining,
    }).toEqual({ rowsPerAnonymousVisit: 1, expiredRowsAfterSweep: 0 });
  }, 120000);

  it('F22: the runtime worker identity cannot erase audit rows that are inside the retention period', async () => {
    const environment = readEnvironment();
    // Both facts are read from the API process's own configuration. The test
    // itself still needs the worker identity to attempt the deletion, so it is
    // taken from the operator configuration instead (see the #44 evidence).
    const api: Record<string, unknown> = readApiEnvironment();
    const apiHoldsWorkerCredential = Boolean(api.WORKER_DATABASE_URL);
    const apiHoldsSchemaOwnerCredential = Boolean(api.MIGRATION_DATABASE_URL);
    const marker = randomUUID();
    await admin.query(
      "INSERT INTO audit_event(id, action, correlation_id, outcome) VALUES ($1, 'audit.tamper.probe', $1, 'success')",
      [marker],
    );
    const worker = new Pool({
      connectionString: environment.WORKER_DATABASE_URL,
      max: 1,
    });
    let honest = 'deleted';
    let forged = 'deleted';
    try {
      const client = await worker.connect();
      try {
        // Control: with the real clock the guard refuses a fresh row.
        await client
          .query('DELETE FROM audit_event WHERE id = $1', [marker])
          .catch(() => {
            honest = 'refused';
          });
        // The "clock" the guard reads is a setting any session may write.
        await client.query(
          "SELECT set_config('aegis.retention_now', '2999-01-01T00:00:00Z', false)",
        );
        await client
          .query('DELETE FROM audit_event WHERE id = $1', [marker])
          .catch(() => {
            forged = 'refused';
          });
      } finally {
        client.release();
      }
    } finally {
      await worker.end();
    }
    const survives =
      (await admin.query('SELECT 1 FROM audit_event WHERE id = $1', [marker]))
        .rowCount === 1;
    expect({
      apiHoldsWorkerCredential,
      apiHoldsSchemaOwnerCredential,
      deleteWithRealClock: honest,
      deleteWithForgedClock: forged,
      freshAuditRowSurvives: survives,
    }).toEqual({
      apiHoldsWorkerCredential: false,
      apiHoldsSchemaOwnerCredential: false,
      deleteWithRealClock: 'refused',
      deleteWithForgedClock: 'refused',
      freshAuditRowSurvives: true,
    });
  }, 120000);

  /** What the fixes must still allow, and the edges they introduced. */
  describe('behaviour the fixes must preserve', () => {
    it('F2: an offering-scoped security officer acts inside their scope, but never on a privileged account', async () => {
      const approver = await actor('Synthetic scope approver');
      const officer = await actor('Synthetic scoped officer');
      const member = await actor('Synthetic enrolled account');
      const privileged = await actor('Synthetic enrolled registrar');
      const offeringId = await offering();
      await productionGrant({
        id: randomUUID(),
        userId: officer.userId,
        roleCode: 'security_officer',
        scopeType: 'OFFERING',
        scopeId: offeringId,
        actorId: approver.userId,
      });
      await officer.login();
      for (const account of [member, privileged])
        await enroll(account, offeringId, approver);
      await seedPrivilegedRole(admin, {
        userId: privileged.userId,
        roleCode: 'registrar',
      });
      const suspend = (account: Actor) =>
        officer.post('/api/accounts/lifecycle/suspend', {
          accountEmail: account.email,
          reason: 'SECURITY_INCIDENT',
          expectedStatus: 'ACTIVE',
        });
      expect((await suspend(privileged)).status).toBe(403);
      expect((await suspend(member)).status).toBe(201);
    }, 120000);

    it('F8: an account whose recovery link lapsed can be recovered again', async () => {
      const support = await actor('Synthetic repeat support officer');
      const victim = await actor('Synthetic twice recovered account');
      await seedSupportOfficer(admin, {
        userId: support.userId,
        actions: ['recovery.record', 'recovery.read'],
      });
      const record = () =>
        support.post('/api/recovery/requests', {
          accountEmail: victim.email,
          verificationMethod: 'TELEPHONE_CALLBACK',
          channel: 'UNIVERSITY_EMAIL',
        });
      expect((await record()).status).toBe(201);
      // While the first link is live a second one is a conflict.
      expect((await record()).status).toBe(409);
      // Two hours pass. The request's window is immutable, so the fixture moves
      // it with the guard off.
      const client = await admin.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          'ALTER TABLE recovery_request DISABLE TRIGGER recovery_request_guard',
        );
        await client.query(
          `UPDATE recovery_request SET requested_at = requested_at - interval '2 hours',
             expires_at = expires_at - interval '2 hours' WHERE user_id = $1`,
          [victim.userId],
        );
        await client.query(
          'ALTER TABLE recovery_request ENABLE TRIGGER recovery_request_guard',
        );
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      expect((await record()).status).toBe(201);
    }, 120000);

    it('F13: a student’s own new attempt still withdraws their grade from publication', async () => {
      const instructor = await actor('Synthetic own-event instructor');
      const student = await actor('Synthetic resubmitting student');
      const offeringId = await offering();
      const assignmentId = await seedAssignment(admin, {
        offeringId,
        createdBy: instructor.userId,
        dueAt: pastDue,
        maxScore: 100,
      });
      await teach(
        instructor,
        offeringId,
        'instructor',
        ['grade.draft', 'grade.read', 'grade.publish'],
        instructor,
      );
      const enrollmentId = await enroll(student, offeringId, instructor);
      await submittedWork(student, enrollmentId, offeringId, assignmentId, 'o');
      const read = async () => {
        const item = (
          await instructor.browser.get(
            `/api/grades/assignments?assignmentId=${assignmentId}`,
          )
        ).body.items[0];
        return { item, student: item.students[0] };
      };
      const before = await read();
      const draft = await instructor.post('/api/grades/drafts', {
        assignmentId,
        enrollmentId,
        attemptId: before.student.eligibleAttemptId,
        score: 70,
        feedback: '',
        expectedEligibilityVersion: before.item.eligibilityVersion,
        expectedMaximumScore: before.item.maxScore,
      });
      expect(draft.status).toBe(201);
      const csrf = (await student.browser.get('/api/auth/csrf')).body.csrfToken;
      expect(
        (
          await student.browser
            .post('/api/submissions')
            .set('origin', origin)
            .set('x-csrf-token', csrf)
            .field('assignmentId', assignmentId)
            .field('filename', 'again.pdf')
            .attach('file', syntheticPdf(), 'again.pdf')
        ).status,
      ).toBe(201);
      expect((await read()).student.draft).toMatchObject({
        stale: true,
        staleReason: 'REVISION_CHANGED',
      });
      // ...and a caller still holding the old revision is refused.
      const refused = await instructor.post(
        `/api/grades/drafts/${draft.body.id}/confirm`,
        {
          expectedEligibilityVersion: before.item.eligibilityVersion,
          expectedMaximumScore: before.item.maxScore,
          expectedVersion: 0,
        },
      );
      expect(refused.status).toBe(409);
    }, 120000);

    it('F19: an officer starts the clock of a profile somebody else registered, from its registration onwards', async () => {
      const registrar = await actor('Synthetic evaluator registrar');
      const auditor = await actor('Synthetic second auditor');
      const evaluator = await actor('Synthetic registered evaluator');
      await grant(auditor, await offering(), 'auditor', ['privacy.record']);
      await admin.query(
        'INSERT INTO evaluator_profile(user_id, created_by) VALUES ($1,$2)',
        [evaluator.userId, registrar.userId],
      );
      const discussion = (at: Date) =>
        auditor.post('/api/privacy/profiles/discussion', {
          accountEmail: evaluator.email,
          finalDiscussionAt: at.toISOString(),
        });
      expect(
        (await discussion(new Date(Date.now() - 40 * 86400000))).status,
      ).toBe(409);
      expect((await discussion(new Date())).status).toBe(201);
    }, 120000);

    it('F20: the worker identity offers held coursework for another scan, once an hour', async () => {
      const instructor = await actor('Synthetic rescan instructor');
      const student = await actor('Synthetic rescan student');
      const offeringId = await offering();
      const assignmentId = await seedAssignment(admin, {
        offeringId,
        createdBy: instructor.userId,
        dueAt: new Date('2027-01-15T23:59:00.000Z'),
      });
      const enrollmentId = await enroll(student, offeringId, instructor);
      const receivedAt = new Date(Date.now() - 25 * 3600000);
      const fileId = await seedReceipt(admin, {
        offeringId,
        ownerPersonId: student.personId,
        receivedAt,
      });
      await seedAttempt(admin, {
        assignmentId,
        enrollmentId,
        offeringId,
        personId: student.personId,
        privateFileId: fileId,
        createdBy: student.userId,
      });
      const worker = new Pool({
        connectionString: readEnvironment().WORKER_DATABASE_URL,
      });
      try {
        await sweepPrivateFiles(worker, privateFilesGuard());
        await sweepPrivateFiles(worker, privateFilesGuard());
      } finally {
        await worker.end();
      }
      const offered = await admin.query(
        "SELECT count(*)::int AS total FROM outbox_event WHERE topic='private_file.scan' AND payload->>'privateFileId'=$1",
        [fileId],
      );
      // Two sweeps either side of an hour boundary may each offer it.
      expect([1, 2]).toContain(offered.rows[0].total);
    }, 120000);
  });
});
