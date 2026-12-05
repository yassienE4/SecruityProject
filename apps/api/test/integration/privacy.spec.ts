import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import request from 'supertest';
import { generateSync } from 'otplib';
import { previousTotpEpoch } from '../helpers/totp';
import { createApplication } from '../../src/create-app';
import { readEnvironment } from '../../src/environment';
import { tokenDigest } from '../../src/invitation-crypto';
import { sweepRetention } from '../../src/retention';
import { erasedRecord, openRecord, sealRecord } from '../../src/record-crypto';
import { wrapSubjectKey } from '../../src/subject-keys';
import { resetAttemptLedger } from '../helpers/attempts';
import { seedAccount, type SeededAccount } from '../helpers/recovery';
import {
  pinRetentionClock,
  seedEvaluatorDiscussion,
  seedPrivacyOfficer,
} from '../helpers/privacy';
import {
  seedAcademicTerm,
  seedCourse,
  seedOffering,
  seedOrgUnit,
} from '../helpers/catalog';
import {
  markPublished,
  seedAssignment,
  seedEnrollment,
} from '../helpers/assignments';
import { seedAttempt, seedReceipt } from '../helpers/submissions';
import { seedGradeDraft } from '../helpers/grades';
import { seedAmendment } from '../helpers/amendments';
import { seedPublication } from '../helpers/publications';

const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';
const day = 86_400_000;
/** A deadline that has demonstrably passed, so publication is not blocked. */
const pastDue = new Date('2026-10-01T23:59:00.000Z');
const timelyReceipt = new Date('2026-09-20T10:00:00.000Z');

type Actor = {
  userId: string;
  personId: string;
  email: string;
  browser: ReturnType<typeof request.agent>;
  post: (path: string, body?: object) => Promise<request.Response>;
  get: (path: string) => Promise<request.Response>;
};

/**
 * Privacy rights requests and bounded retention through HTTP and real
 * PostgreSQL.
 *
 * The two claims the suite exists to test, rather than to assert in prose:
 *
 *   * **account closure is not deletion** — an approved erasure ends access and
 *     every retained academic, revision and audit row still exists afterwards;
 *   * **retention is not continued access** — the sweep ends access to an expired
 *     evaluator profile, writes a reconciliation row, and never touches academic
 *     history or a not-yet-due profile.
 */
describe('privacy requests and retention through HTTP and real PostgreSQL', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let runtimePool: Pool;
  /**
   * The retention identity. The sweep must run as this role and not as the API
   * role: the API role holds no `DELETE` at all, so a test that ran the sweep as
   * `aegis_api` would prove nothing about the grants the worker actually has.
   */
  let worker: Pool;

  beforeAll(async () => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable database required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    runtimePool = new Pool({ connectionString: environment.DATABASE_URL });
    worker = new Pool({ connectionString: environment.WORKER_DATABASE_URL });
    runtime = await createApplication();
    await resetAttemptLedger(admin);
  });

  afterAll(async () => {
    await admin?.query('DELETE FROM identity_attempt');
    await runtime?.close();
    await runtimePool?.end();
    await worker?.end();
    await admin?.end();
  });

  beforeEach(async () => {
    await resetAttemptLedger(admin);
    // Revoking grants between cases keeps a later denial about authority rather
    // than about an earlier case's fixture.
    await admin.query(
      'UPDATE permission_grant SET revoked_at = clock_timestamp() WHERE revoked_at IS NULL',
    );
  });

  /**
   * One enrolled synthetic actor with a real verified factor, so a denial is
   * never an artefact of an unauthenticated session.
   */
  async function actor(displayName: string): Promise<Actor> {
    const fixture = await seedAccount(admin, { displayName });
    const browser = request.agent(runtime.application.getHttpServer());
    async function post(path: string, body: object = {}) {
      const csrf = (await browser.get('/api/auth/csrf')).body.csrfToken;
      return browser
        .post(path)
        .set('origin', origin)
        .set('x-csrf-token', csrf)
        .send(body);
    }
    expect(
      (await post('/api/activation', { token: fixture.token, password }))
        .status,
    ).toBe(201);
    const enrollment = await post('/api/auth/enrollment');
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
    return {
      userId: fixture.userId,
      personId: fixture.personId,
      email: fixture.email,
      browser,
      post,
      get: (path: string) => browser.get(path),
    };
  }

  /** An auditor: the catalog role that may record, read and operate retention. */
  async function auditor(
    actions: readonly string[] = [
      'privacy.record',
      'privacy.read',
      'privacy.review',
      'retention.operate',
    ],
  ) {
    const officer = await actor('Synthetic privacy auditor');
    await seedPrivacyOfficer(admin, {
      userId: officer.userId,
      roleCode: 'auditor',
      actions,
    });
    return officer;
  }

  /** A designated authority: may review and read, but never record or operate. */
  async function reviewerOnly() {
    const officer = await actor('Synthetic privacy reviewer');
    await seedPrivacyOfficer(admin, {
      userId: officer.userId,
      roleCode: 'designated_authority',
      actions: ['privacy.read', 'privacy.review'],
    });
    return officer;
  }

  function record(acting: Actor, subject: Actor | SeededAccount, kind: string) {
    return acting.post('/api/privacy/requests', {
      accountEmail: subject.email,
      kind,
      verificationMethod: 'TELEPHONE_CALLBACK',
      channel: 'REGISTRY_TELEPHONE',
    });
  }

  async function auditCount(targetId: string, action?: string) {
    return (
      await admin.query(
        `SELECT count(*)::int AS count FROM audit_event
         WHERE target_id = $1 ${action ? 'AND action = $2' : ''}`,
        action ? [targetId, action] : [targetId],
      )
    ).rows[0].count as number;
  }

  async function accountStatus(userId: string) {
    return (
      await admin.query(
        'SELECT status, disabled_at AS "disabledAt" FROM user_account WHERE id = $1',
        [userId],
      )
    ).rows[0] as { status: string; disabledAt: Date | null };
  }

  function short() {
    return randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase();
  }

  /**
   * A retained academic record for one person: an enrollment, a clean attempt, a
   * reviewer-confirmed draft, a published revision 1 and an approved amendment
   * that produced revision 2.
   *
   * Written at the database seam because the API's own publication path needs
   * HTTP actors and a passed deadline; every row still passes the real guards, so
   * this is history the system itself would have accepted, not a shape invented
   * for the test. The point of the fixture is that a privacy request and the
   * retention sweep must both leave every one of these rows exactly where it is.
   */
  async function seedRetainedHistory(
    subject: Actor,
    author: Actor,
    approver: Actor,
  ) {
    const university =
      (await admin.query("SELECT id FROM org_unit WHERE kind='UNIVERSITY'"))
        .rows[0]?.id ??
      (await seedOrgUnit(admin, {
        kind: 'UNIVERSITY',
        code: 'PRIV-UNI',
        name: 'Synthetic University',
      }));
    const faculty = await seedOrgUnit(admin, {
      kind: 'FACULTY',
      parentId: university,
      code: `FAC-${short()}`,
      name: 'Synthetic Faculty of Privacy',
    });
    const department = await seedOrgUnit(admin, {
      kind: 'DEPARTMENT',
      parentId: faculty,
      code: `DEP-${short()}`,
      name: 'Synthetic Department of Privacy',
    });
    const term = await seedAcademicTerm(admin, {
      code: `T-PRIV-${short()}`,
      startsAt: new Date('2026-09-05T08:00:00.000Z'),
      endsAt: new Date('2027-05-20T18:00:00.000Z'),
    });
    const offering = await seedOffering(admin, {
      courseId: await seedCourse(admin, {
        departmentId: department,
        code: `PRIV-${short()}`,
      }),
      termId: term,
      orgUnitId: department,
      sectionCode: 'A',
      status: 'OPEN',
    });
    const assignmentId = await seedAssignment(admin, {
      offeringId: offering,
      createdBy: author.userId,
      dueAt: pastDue,
      maxScore: 100,
    });
    const enrollmentId = await seedEnrollment(admin, {
      userId: subject.userId,
      personId: subject.personId,
      offeringId: offering,
      changedBy: author.userId,
    });
    const privateFileId = await seedReceipt(admin, {
      offeringId: offering,
      ownerPersonId: subject.personId,
      state: 'CLEAN',
      receivedAt: timelyReceipt,
    });
    const attemptId = await seedAttempt(admin, {
      assignmentId,
      enrollmentId,
      offeringId: offering,
      personId: subject.personId,
      privateFileId,
      createdBy: subject.userId,
    });
    const draft = await seedGradeDraft(admin, {
      assignmentId,
      enrollmentId,
      offeringId: offering,
      personId: subject.personId,
      attemptId,
      createdBy: author.userId,
      score: 64,
      feedback: 'Retained feedback.',
    });
    // Sign-off happens before publication, because ordinary grading closes once a
    // result exists (`grade_draft_guard`).
    await admin.query(
      `UPDATE grade_draft SET confirmed_by=$2, confirmed_at=clock_timestamp()
       WHERE id=$1`,
      [draft.draftId, author.userId],
    );
    await markPublished(admin, assignmentId);
    const stored = (
      await admin.query(
        `SELECT attempt_id AS "attemptId", score,
           feedback_plaintext AS feedback, maximum_score AS "maximumScore",
           eligibility_version AS "eligibilityVersion"
         FROM grade_draft WHERE id=$1`,
        [draft.draftId],
      )
    ).rows[0] as {
      attemptId: string;
      score: number;
      feedback: string;
      maximumScore: number;
      eligibilityVersion: number;
    };
    const container = {
      gradeId: draft.gradeId,
      assignmentId,
      enrollmentId,
      personId: subject.personId,
      offeringId: offering,
      attemptId: stored.attemptId,
      publishedBy: author.userId,
      maximumScore: stored.maximumScore,
      eligibilityVersion: stored.eligibilityVersion,
    };
    const firstRevision = await seedPublication(admin, {
      ...container,
      revision: 1,
      score: stored.score,
      feedback: stored.feedback,
    });
    // A correction is only ever an approved amendment (#20), so the retained
    // history includes one: revision 2 cites the approved payload exactly.
    const amendmentId = await seedAmendment(admin, {
      gradeId: draft.gradeId,
      assignmentId,
      enrollmentId,
      personId: subject.personId,
      offeringId: offering,
      attemptId: stored.attemptId,
      proposedScore: 85,
      proposedFeedback: 'A corrected retained mark.',
      reason: 'The second answer was marked against the wrong rubric band.',
      requestedBy: author.userId,
    });
    await admin.query(
      `UPDATE grade_amendment SET status='APPROVED', version=1,
         decided_by=$2, decided_at=clock_timestamp(), resulting_revision=2
       WHERE id=$1`,
      [amendmentId, approver.userId],
    );
    const secondRevision = await seedPublication(admin, {
      ...container,
      revision: 2,
      score: 85,
      feedback: 'A corrected retained mark.',
      amendmentId,
    });
    return {
      assignmentId,
      enrollmentId,
      publicationIds: [firstRevision, secondRevision],
      amendmentId,
    };
  }

  describe('recording and reviewing a request', () => {
    it('records only minimised metadata and requires the exact action', async () => {
      const officer = await auditor();
      const subject = await actor('Synthetic privacy subject');
      const created = await record(officer, subject, 'ACCESS');
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({
        kind: 'ACCESS',
        status: 'PENDING_REVIEW',
        version: 0,
        outcome: null,
      });
      // Four bounded fields in, nothing personal out.
      expect(Object.keys(created.body)).not.toContain('accountEmail');
      expect(JSON.stringify(created.body)).not.toContain(subject.email);
      expect(await auditCount(created.body.id, 'privacy.requested')).toBe(1);

      const columns = (
        await admin.query(
          "SELECT column_name FROM information_schema.columns WHERE table_name = 'privacy_request'",
        )
      ).rows.map((row) => row.column_name as string);
      expect(
        columns.some((column) =>
          /document|upload|attachment|note|comment|narrative|detail/i.test(
            column,
          ),
        ),
      ).toBe(false);

      // A reviewer-only authority cannot record.
      const reviewer = await reviewerOnly();
      expect((await record(reviewer, subject, 'RESTRICTION')).status).toBe(403);
      // An actor with no privacy duty at all cannot read the queue.
      const outsider = await actor('Synthetic privacy outsider');
      expect((await outsider.get('/api/privacy/requests')).status).toBe(403);
      expect((await outsider.get('/api/privacy/retention')).status).toBe(403);
    });

    it('rejects an extra field, a foreign origin and an oversized body', async () => {
      const officer = await auditor();
      const subject = await actor('Synthetic privacy subject');
      const withNote = await officer.post('/api/privacy/requests', {
        accountEmail: subject.email,
        kind: 'ACCESS',
        verificationMethod: 'IN_PERSON',
        channel: 'IN_PERSON_DESK',
        note: 'a case narrative the workflow must never hold',
      });
      expect(withNote.status).toBe(400);

      const csrf = (await officer.browser.get('/api/auth/csrf')).body.csrfToken;
      const foreign = await officer.browser
        .post('/api/privacy/requests')
        .set('origin', 'http://127.0.0.1:3999')
        .set('x-csrf-token', csrf)
        .send({
          accountEmail: subject.email,
          kind: 'ACCESS',
          verificationMethod: 'IN_PERSON',
          channel: 'IN_PERSON_DESK',
        });
      expect(foreign.status).toBe(403);

      const noCsrf = await officer.browser
        .post('/api/privacy/requests')
        .set('origin', origin)
        .send({
          accountEmail: subject.email,
          kind: 'ACCESS',
          verificationMethod: 'IN_PERSON',
          channel: 'IN_PERSON_DESK',
        });
      expect(noCsrf.status).toBe(403);
      expect(
        (
          await admin.query(
            'SELECT count(*)::int AS count FROM privacy_request WHERE subject_user_id = $1',
            [subject.userId],
          )
        ).rows[0].count,
      ).toBe(0);
    });

    it('refuses a duplicate live request of the same kind without a second row', async () => {
      const officer = await auditor();
      const subject = await actor('Synthetic privacy subject');
      expect((await record(officer, subject, 'ERASURE')).status).toBe(201);
      expect((await record(officer, subject, 'ERASURE')).status).toBe(409);
      // A different kind is a different request and is allowed.
      expect((await record(officer, subject, 'ACCESS')).status).toBe(201);
      expect(
        (
          await admin.query(
            'SELECT count(*)::int AS count FROM privacy_request WHERE subject_user_id = $1',
            [subject.userId],
          )
        ).rows[0].count,
      ).toBe(2);
    });

    it('derives the outcome from the kind and refuses a client-chosen one', async () => {
      const officer = await auditor();
      const subject = await actor('Synthetic privacy subject');
      const created = await record(officer, subject, 'ACCESS');
      const decided = await officer.post(
        `/api/privacy/requests/${created.body.id}/decision`,
        {
          decision: 'APPROVE',
          expectedVersion: 0,
          expectedStatus: 'PENDING_REVIEW',
        },
      );
      expect(decided.status).toBe(201);
      expect(decided.body).toMatchObject({
        status: 'APPROVED',
        outcome: 'access-disclosed',
        version: 1,
      });
      const rewritten = await officer.post(
        `/api/privacy/requests/${created.body.id}/decision`,
        {
          decision: 'APPROVE',
          expectedVersion: 0,
          expectedStatus: 'PENDING_REVIEW',
          outcome: 'everything-erased',
        },
      );
      expect(rewritten.status).toBe(400);
    });

    it('refuses a stale version and a double decision', async () => {
      const officer = await auditor();
      const subject = await actor('Synthetic privacy subject');
      const created = await record(officer, subject, 'ACCESS');
      const first = await officer.post(
        `/api/privacy/requests/${created.body.id}/decision`,
        {
          decision: 'APPROVE',
          expectedVersion: 0,
          expectedStatus: 'PENDING_REVIEW',
        },
      );
      expect(first.status).toBe(201);
      const second = await officer.post(
        `/api/privacy/requests/${created.body.id}/decision`,
        {
          decision: 'APPROVE',
          expectedVersion: 0,
          expectedStatus: 'PENDING_REVIEW',
        },
      );
      expect([409, 403]).toContain(second.status);
      expect(await auditCount(created.body.id, 'privacy.approved')).toBe(1);
    });
  });

  describe('independence', () => {
    it('refuses self-review at person granularity even with another account', async () => {
      const officer = await auditor();
      const subject = await actor('Synthetic privacy subject');
      // A second account for the *same person*: the reviewer holds the exact
      // action but is the subject.
      const shadow = await seedAccount(admin, {
        personId: subject.personId,
        email: `shadow-${randomUUID()}@example.invalid`,
      });
      await admin.query(
        `INSERT INTO role(id,code) VALUES (gen_random_uuid(),'auditor') ON CONFLICT(code) DO NOTHING`,
      );
      const assignmentId = randomUUID();
      await admin.query(
        `INSERT INTO role_assignment(id,user_id,role_id,scope_type,valid_from)
         VALUES ($1,$2,(SELECT id FROM role WHERE code='auditor'),'UNIVERSITY',clock_timestamp())`,
        [assignmentId, shadow.userId],
      );
      for (const action of ['privacy.read', 'privacy.review'])
        await admin.query(
          `INSERT INTO permission_grant(id,assignment_id,action,resource_kind)
           VALUES ($1,$2,$3,'governance')`,
          [randomUUID(), assignmentId, action],
        );
      const browser = request.agent(runtime.application.getHttpServer());
      async function post(path: string, body: object = {}) {
        const csrf = (await browser.get('/api/auth/csrf')).body.csrfToken;
        return browser
          .post(path)
          .set('origin', origin)
          .set('x-csrf-token', csrf)
          .send(body);
      }
      expect(
        (await post('/api/activation', { token: shadow.token, password }))
          .status,
      ).toBe(201);
      const enrollment = await post('/api/auth/enrollment');
      const verified = await post('/api/auth/factor', {
        code: generateSync({
          secret: enrollment.body.secret,
          epoch: await previousTotpEpoch(),
        }),
        method: 'totp',
      });
      expect(verified.status).toBe(201);

      const created = await record(officer, subject, 'ERASURE');
      expect(created.status).toBe(201);
      const selfReview = await post(
        `/api/privacy/requests/${created.body.id}/decision`,
        {
          decision: 'APPROVE',
          expectedVersion: 0,
          expectedStatus: 'PENDING_REVIEW',
        },
      );
      expect(selfReview.status).toBe(403);
      expect(
        (
          await admin.query(
            'SELECT status FROM privacy_request WHERE id = $1',
            [created.body.id],
          )
        ).rows[0].status,
      ).toBe('PENDING_REVIEW');
    });

    it('allows the recorder to decide a disclosure but refuses it for an erasure', async () => {
      const officer = await auditor();
      const subject = await actor('Synthetic privacy subject');

      const disclosure = await record(officer, subject, 'ACCESS');
      expect(
        (
          await officer.post(
            `/api/privacy/requests/${disclosure.body.id}/decision`,
            {
              decision: 'APPROVE',
              expectedVersion: 0,
              expectedStatus: 'PENDING_REVIEW',
            },
          )
        ).status,
      ).toBe(201);

      const erasure = await record(officer, subject, 'ERASURE');
      expect(erasure.status).toBe(201);
      expect(
        (
          await officer.post(
            `/api/privacy/requests/${erasure.body.id}/decision`,
            {
              decision: 'APPROVE',
              expectedVersion: 0,
              expectedStatus: 'PENDING_REVIEW',
            },
          )
        ).status,
      ).toBe(403);

      // A genuinely different reviewer can decide it.
      const reviewer = await reviewerOnly();
      expect(
        (
          await reviewer.post(
            `/api/privacy/requests/${erasure.body.id}/decision`,
            {
              decision: 'APPROVE',
              expectedVersion: 0,
              expectedStatus: 'PENDING_REVIEW',
            },
          )
        ).status,
      ).toBe(201);
    });
  });

  describe('account closure is not deletion', () => {
    it('closes access on an approved erasure and keeps every retained row', async () => {
      const officer = await auditor();
      const reviewer = await reviewerOnly();
      const subject = await actor('Synthetic privacy subject');

      // A retained academic row, an audit row and a role assignment that must
      // survive the closure untouched.
      const retainedAudit = randomUUID();
      await admin.query(
        `INSERT INTO audit_event(id, action, target_id, correlation_id, outcome)
         VALUES ($1,'synthetic.retained',$2,gen_random_uuid(),'success')`,
        [retainedAudit, subject.userId],
      );
      const retainedPerson = subject.personId;
      // SRS M07-05: a live per-student data key and free text sealed under it.
      const subjectKeyId = randomUUID();
      const dataKey = randomBytes(32);
      const wrapping = wrapSubjectKey(subjectKeyId, subject.personId, dataKey);
      await admin.query(
        'INSERT INTO subject_key(id, person_id, wrapping_key_version, wrapped_key) VALUES ($1,$2,$3,$4)',
        [subjectKeyId, subject.personId, wrapping.version, wrapping.wrapped],
      );
      const sealedContext = randomUUID();
      const sealed = sealRecord(
        'grade-feedback',
        sealedContext,
        'Private remark about the subject.',
        { id: subjectKeyId, material: dataKey },
      );
      const assignmentsBefore = (
        await admin.query(
          'SELECT count(*)::int AS count FROM role_assignment WHERE user_id = $1',
          [subject.userId],
        )
      ).rows[0].count as number;

      const created = await record(officer, subject, 'ERASURE');
      expect(created.status).toBe(201);
      expect(
        (
          await reviewer.post(
            `/api/privacy/requests/${created.body.id}/decision`,
            {
              decision: 'APPROVE',
              expectedVersion: 0,
              expectedStatus: 'PENDING_REVIEW',
            },
          )
        ).body,
      ).toMatchObject({ status: 'APPROVED', outcome: 'profile-access-closed' });

      // The request cannot be completed while the account still has access. This
      // is enforced by the database trigger, not only the service.
      await expect(
        admin.query(
          "UPDATE privacy_request SET status='COMPLETED', completed_at=clock_timestamp(), version=2 WHERE id=$1",
          [created.body.id],
        ),
      ).rejects.toThrow(/access is closed/);

      const completed = await reviewer.post(
        `/api/privacy/requests/${created.body.id}/complete`,
        { expectedVersion: 1 },
      );
      expect(completed.status).toBe(201);
      expect(completed.body).toMatchObject({
        status: 'COMPLETED',
        outcome: 'profile-access-closed',
        accessChanged: true,
      });

      const state = await accountStatus(subject.userId);
      expect(state.status).toBe('CLOSED');
      expect(state.disabledAt).not.toBeNull();
      // The data key is destroyed, audited by account, and the text it sealed
      // now reads as erased; the key cannot be brought back or deleted.
      const key = (
        await admin.query(
          'SELECT wrapped_key, destroyed_at FROM subject_key WHERE id = $1',
          [subjectKeyId],
        )
      ).rows[0];
      expect(key.wrapped_key).toBeNull();
      expect(key.destroyed_at).not.toBeNull();
      expect(
        await auditCount(subject.userId, 'privacy.subject-key.destroyed'),
      ).toBe(1);
      expect(
        openRecord(
          'grade-feedback',
          sealedContext,
          sealed,
          new Map([[subjectKeyId, null]]),
        ),
      ).toBe(erasedRecord);
      await expect(
        admin.query(
          'UPDATE subject_key SET wrapped_key = $2, destroyed_at = NULL WHERE id = $1',
          [subjectKeyId, wrapping.wrapped],
        ),
      ).rejects.toThrow(/only be destroyed, once/);
      await expect(
        admin.query('DELETE FROM subject_key WHERE id = $1', [subjectKeyId]),
      ).rejects.toThrow(/never deleted/);
      // Access really is gone: the subject's own session resolves to anonymous
      // and every protected route denies.
      expect((await subject.get('/api/auth/session')).status).toBe(200);
      expect((await subject.get('/api/auth/session')).body.status).toBe(
        'anonymous',
      );
      expect((await subject.get('/api/privacy/requests')).status).toBe(403);

      // Nothing retained was deleted.
      expect(
        (
          await admin.query('SELECT id FROM person WHERE id = $1', [
            retainedPerson,
          ])
        ).rows,
      ).toHaveLength(1);
      expect(
        (
          await admin.query('SELECT id FROM user_account WHERE id = $1', [
            subject.userId,
          ])
        ).rows,
      ).toHaveLength(1);
      expect(
        (
          await admin.query('SELECT id FROM audit_event WHERE id = $1', [
            retainedAudit,
          ])
        ).rows,
      ).toHaveLength(1);
      expect(
        (
          await admin.query(
            'SELECT status FROM privacy_request WHERE id = $1',
            [created.body.id],
          )
        ).rows[0].status,
      ).toBe('COMPLETED');
      expect(
        (
          await admin.query(
            'SELECT count(*)::int AS count FROM role_assignment WHERE user_id = $1',
            [subject.userId],
          )
        ).rows[0].count,
      ).toBe(assignmentsBefore);
      // Secrets are gone: no factor, code, session or live token.
      for (const table of ['totp_factor', 'recovery_code', 'mfa_challenge'])
        expect(
          (
            await admin.query(
              `SELECT count(*)::int AS count FROM ${table} WHERE user_id = $1 AND ${table === 'mfa_challenge' ? 'revoked_at IS NULL' : 'true'}`,
              [subject.userId],
            )
          ).rows[0].count,
        ).toBe(0);
      expect(
        (
          await admin.query(
            'SELECT count(*)::int AS count FROM action_token WHERE user_id = $1 AND consumed_at IS NULL',
            [subject.userId],
          )
        ).rows[0].count,
      ).toBe(0);
      expect(await auditCount(created.body.id, 'privacy.completed')).toBe(1);
    });

    it('does not delete a published grade revision when the subject is closed', async () => {
      const officer = await auditor();
      const reviewer = await reviewerOnly();
      const subject = await actor('Synthetic privacy subject with history');
      const marker = await actor('Synthetic retained-history author');

      // A retained academic chain: enrollment, clean attempt, confirmed draft,
      // published revision 1 and an approved amendment that produced revision 2.
      const publication = await seedRetainedHistory(subject, marker, officer);

      const created = await record(officer, subject, 'ERASURE');
      await reviewer.post(`/api/privacy/requests/${created.body.id}/decision`, {
        decision: 'APPROVE',
        expectedVersion: 0,
        expectedStatus: 'PENDING_REVIEW',
      });
      expect(
        (
          await reviewer.post(
            `/api/privacy/requests/${created.body.id}/complete`,
            { expectedVersion: 1 },
          )
        ).status,
      ).toBe(201);

      // Both published revisions, the amendment, the attempt and the receipt still
      // exist, byte for byte, after the account's access was closed.
      for (const [table, column, ids] of [
        ['grade_publication', 'id', publication.publicationIds],
        ['grade_amendment', 'id', [publication.amendmentId]],
      ] as const)
        for (const id of ids)
          expect(
            (
              await admin.query(
                `SELECT ${column} FROM ${table} WHERE ${column} = $1`,
                [id],
              )
            ).rows,
          ).toHaveLength(1);
      expect(
        (
          await admin.query(
            'SELECT revision FROM grade_publication WHERE assignment_id = $1 ORDER BY revision',
            [publication.assignmentId],
          )
        ).rows.map((row) => row.revision as number),
      ).toEqual([1, 2]);
      expect(
        (
          await admin.query(
            'SELECT count(*)::int AS total FROM submission_attempt WHERE assignment_id = $1',
            [publication.assignmentId],
          )
        ).rows[0].total,
      ).toBe(1);
      expect(
        (
          await admin.query(
            `SELECT count(*)::int AS total FROM private_file
             WHERE owner_person_id = $1 AND deleted_at IS NULL`,
            [subject.personId],
          )
        ).rows[0].total,
      ).toBe(1);
      // The published revision is not merely present, it is still undeletable.
      await expect(
        admin.query('DELETE FROM grade_publication WHERE id = $1', [
          publication.publicationIds[0],
        ]),
      ).rejects.toThrow(/Published results are immutable/);
    });

    it('leaves a rejected request with access unchanged', async () => {
      const officer = await auditor();
      const reviewer = await reviewerOnly();
      const subject = await actor('Synthetic privacy subject');
      const created = await record(officer, subject, 'ERASURE');
      expect(
        (
          await reviewer.post(
            `/api/privacy/requests/${created.body.id}/decision`,
            {
              decision: 'REJECT',
              expectedVersion: 0,
              expectedStatus: 'PENDING_REVIEW',
            },
          )
        ).body,
      ).toMatchObject({ status: 'REJECTED', outcome: null });
      expect((await accountStatus(subject.userId)).status).toBe('ACTIVE');
      expect((await subject.get('/api/auth/session')).status).toBe(200);
    });

    it('rolls the whole decision back when the audit write is refused', async () => {
      const officer = await auditor();
      const subject = await actor('Synthetic privacy subject');
      const created = await record(officer, subject, 'ACCESS');
      await admin.query(
        "CREATE FUNCTION privacy_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action LIKE 'privacy.%' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF; RETURN NEW; END $$",
      );
      await admin.query(
        'CREATE TRIGGER privacy_test_failure BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION privacy_test_failure()',
      );
      try {
        expect(
          (
            await officer.post(
              `/api/privacy/requests/${created.body.id}/decision`,
              {
                decision: 'APPROVE',
                expectedVersion: 0,
                expectedStatus: 'PENDING_REVIEW',
              },
            )
          ).status,
        ).toBe(500);
      } finally {
        await admin.query(
          'DROP TRIGGER privacy_test_failure ON audit_event; DROP FUNCTION privacy_test_failure()',
        );
      }
      expect(
        (
          await admin.query(
            'SELECT status, version FROM privacy_request WHERE id = $1',
            [created.body.id],
          )
        ).rows[0],
      ).toEqual({ status: 'PENDING_REVIEW', version: 0 });
    });
  });

  describe('retention is not continued access', () => {
    beforeEach(async () => {
      // `evaluator_profile`, `retention_extension`, `access_log` and
      // `audit_event` are deliberately undeletable by the runtime identities, so
      // resetting them needs the migration identity's `TRUNCATE` (a
      // statement-level operation that fires no row trigger). Two residues would
      // otherwise decide these assertions instead of the case under test: an
      // earlier case's profile with no `removed_at` remains a sweep candidate,
      // and every integration suite shares one database while its own request
      // recorder keeps appending `access_log` rows — enough to saturate a bounded
      // batch and leave a "second" run looking busy when it is not.
      await admin.query(
        'TRUNCATE evaluator_profile, retention_extension, access_log, audit_event',
      );
      // The request recorder flushes buffered access-log rows on its own timer.
      // These cases assert an exact boundary and an exact idempotent second run,
      // so a background writer that appends freshly-timestamped rows between the
      // two sweeps would make the result depend on wall-clock timing. Flush what
      // is buffered and stop the timer. `stop()` rather than `close()`: the shared
      // recorder is used by every later suite in this process, and closing it here
      // would silently disable access logging for all of them.
      await runtime.accessLog.flush();
      runtime.accessLog.stop();
    });

    /** One account with a recorded final assessed discussion at `instant`. */
    async function evaluator(
      displayName: string,
      finalDiscussionAt: Date,
      recorder: Actor,
    ) {
      const account = await actor(displayName);
      await seedEvaluatorDiscussion(admin, {
        userId: account.userId,
        createdBy: recorder.userId,
        finalDiscussionAt,
      });
      return account;
    }

    async function removalRecord(userId: string) {
      return (
        await admin.query(
          `SELECT count(*)::int AS total FROM retention_reconciliation
           WHERE kind = 'PROFILE_CLOSED' AND subject_user_id = $1`,
          [userId],
        )
      ).rows[0].total as number;
    }

    async function exists(table: string, id: string) {
      return (
        ((
          await admin.query(
            `SELECT count(*)::int AS total FROM ${table} WHERE id = $1`,
            [id],
          )
        ).rows[0].total as number) > 0
      );
    }

    it('removes a profile just past its period and not just before it', async () => {
      const recorder = await actor('Synthetic discussion recorder');
      // Both profiles are anchored to one instant so the only difference between
      // them is which side of the 30 days the sweep's clock lands on.
      const anchor = new Date('2026-06-01T12:00:00.000Z');
      const due = await evaluator(
        'Synthetic evaluator past its period',
        new Date(anchor.getTime() - 31 * day),
        recorder,
      );
      const inside = await evaluator(
        'Synthetic evaluator inside its period',
        new Date(anchor.getTime() - 29 * day),
        recorder,
      );

      const summary = await sweepRetention(worker, { now: anchor, batch: 50 });
      expect(summary.profilesClosed).toBe(1);
      expect(summary.noop).toBe(false);

      // Just past: access is closed and the removal instant is recorded.
      expect((await accountStatus(due.userId)).status).toBe('CLOSED');
      expect(
        (
          await admin.query(
            'SELECT removed_at FROM evaluator_profile WHERE user_id = $1',
            [due.userId],
          )
        ).rows[0].removed_at,
      ).not.toBeNull();
      // Access really is gone: the subject's own session resolves to anonymous.
      expect((await due.get('/api/auth/session')).body.status).toBe(
        'anonymous',
      );

      // Just inside: nothing happened at all.
      expect((await accountStatus(inside.userId)).status).toBe('ACTIVE');
      expect(
        (
          await admin.query(
            'SELECT removed_at FROM evaluator_profile WHERE user_id = $1',
            [inside.userId],
          )
        ).rows[0].removed_at,
      ).toBeNull();
      expect((await inside.get('/api/auth/session')).body.status).toBe(
        'authenticated',
      );

      // Nothing was deleted: the person, the account and the profile row stay.
      expect(await exists('person', due.personId)).toBe(true);
      expect(await exists('user_account', due.userId)).toBe(true);
      expect(
        (
          await admin.query(
            'SELECT count(*)::int AS total FROM evaluator_profile WHERE user_id = $1',
            [due.userId],
          )
        ).rows[0].total,
      ).toBe(1);

      // The closure is evidenced, minimised, and named by period.
      const evidence = (
        await admin.query(
          `SELECT period_name, affected, batch_id FROM retention_reconciliation
           WHERE kind = 'PROFILE_CLOSED' AND subject_user_id = $1`,
          [due.userId],
        )
      ).rows[0] as { period_name: string; affected: number; batch_id: string };
      expect(evidence).toMatchObject({
        period_name: 'evaluator-profile',
        affected: 1,
        batch_id: summary.batchId,
      });
      expect(await auditCount(due.userId, 'privacy.profile.closed')).toBe(1);
      // And the evidence row carries nothing about the person.
      expect(
        JSON.stringify(
          (
            await admin.query(
              'SELECT * FROM retention_reconciliation WHERE batch_id = $1',
              [summary.batchId],
            )
          ).rows,
        ),
      ).not.toMatch(/@example\.invalid|Synthetic evaluator/);
    }, 240000);

    it('honours an explicit extension and refuses to re-date the clock', async () => {
      const officer = await auditor();
      const recorder = await actor('Synthetic discussion recorder');
      // Anchored to the real clock because an extension is recorded *now* and the
      // database requires `extended_until > created_at`: an extension that
      // expires before the instant it is decided is not a decision at all.
      const finalDiscussion = new Date(Date.now() - 90 * day);
      const extended = await evaluator(
        'Synthetic evaluator with an extension',
        finalDiscussion,
        recorder,
      );
      const until = new Date(Date.now() + 30 * day);

      const recorded = await officer.post('/api/privacy/retention/extensions', {
        accountEmail: extended.email,
        extendedUntil: until.toISOString(),
        reason: 'APPEAL_WINDOW',
      });
      expect(recorded.status).toBe(201);
      expect(recorded.body).toMatchObject({ reason: 'APPEAL_WINDOW' });

      // An individual extension never lengthens the global period.
      expect(
        (
          await admin.query(
            "SELECT days FROM retention_setting WHERE name = 'evaluator-profile'",
          )
        ).rows[0].days,
      ).toBe(30);

      // At 31 days this profile would be due without the extension. With it, the
      // sweep must leave access alone.
      const insideExtension = new Date(finalDiscussion.getTime() + 31 * day);
      const before = await sweepRetention(worker, {
        now: insideExtension,
        batch: 50,
      });
      expect(before.profilesClosed).toBe(0);
      expect((await accountStatus(extended.userId)).status).toBe('ACTIVE');
      expect((await extended.get('/api/auth/session')).body.status).toBe(
        'authenticated',
      );

      // Past the extended instant it is due, and the extension — not a re-dated
      // discussion — decided it.
      const after = await sweepRetention(worker, {
        now: new Date(until.getTime() + day),
        batch: 50,
      });
      expect(after.profilesClosed).toBe(1);
      expect((await accountStatus(extended.userId)).status).toBe('CLOSED');
      expect(
        (
          await admin.query(
            'SELECT final_discussion_at FROM evaluator_profile WHERE user_id = $1',
            [extended.userId],
          )
        ).rows[0].final_discussion_at,
      ).toEqual(finalDiscussion);

      // Re-dating the discussion would silently restart the period, so the
      // database refuses it even for the migration identity.
      await expect(
        admin.query(
          'UPDATE evaluator_profile SET final_discussion_at = $2 WHERE user_id = $1',
          [extended.userId, new Date('2026-07-01T12:00:00.000Z')],
        ),
      ).rejects.toThrow(/immutable/);
      // An extension is a recorded decision, not a mutable hold.
      await expect(
        admin.query(
          'UPDATE retention_extension SET extended_until = $1 WHERE user_id = $2',
          [new Date(until.getTime() + 300 * day), extended.userId],
        ),
      ).rejects.toThrow(/immutable/);
      await expect(
        admin.query('DELETE FROM retention_extension WHERE user_id = $1', [
          extended.userId,
        ]),
      ).rejects.toThrow(/cannot be deleted/);
      // A removal instant, once recorded, is not movable either.
      await expect(
        admin.query(
          'UPDATE evaluator_profile SET removed_at = $2 WHERE user_id = $1',
          [extended.userId, new Date(after.now)],
        ),
      ).rejects.toThrow(/immutable/);
    }, 240000);

    it('is idempotent: a second run over the same window reclaims nothing', async () => {
      const recorder = await actor('Synthetic discussion recorder');
      const anchor = new Date('2026-06-01T12:00:00.000Z');
      const due = await evaluator(
        'Synthetic evaluator for idempotency',
        new Date(anchor.getTime() - 40 * day),
        recorder,
      );
      // One access-log row and one audit row, each unambiguously past its period
      // by the time the sweep runs.
      const logId = randomUUID();
      await admin.query(
        `INSERT INTO access_log(id, method, route_class, created_at)
         VALUES ($1,'GET','privacy',$2)`,
        [logId, anchor],
      );
      const auditId = randomUUID();
      await admin.query(
        `INSERT INTO audit_event(id, action, correlation_id, outcome, created_at)
         VALUES ($1,'synthetic.expired',gen_random_uuid(),'success',$2)`,
        [auditId, anchor],
      );

      const now = new Date(anchor.getTime() + 200 * day);
      const batchId = randomUUID();
      const first = await sweepRetention(worker, { now, batch: 50, batchId });
      expect(first.profilesClosed).toBe(1);
      expect(first.accessLog).toBeGreaterThanOrEqual(1);
      expect(first.auditEvents).toBeGreaterThanOrEqual(1);
      expect(first.noop).toBe(false);
      expect((await accountStatus(due.userId)).status).toBe('CLOSED');
      expect(await exists('access_log', logId)).toBe(false);
      expect(await exists('audit_event', auditId)).toBe(false);

      // One reconciliation row per category and exactly one sweep row — not one
      // per reclaimed row.
      expect(
        (
          await admin.query(
            `SELECT count(*)::int AS total FROM retention_reconciliation
             WHERE batch_id = $1 AND kind = 'RETENTION_SWEEP'`,
            [batchId],
          )
        ).rows[0].total,
      ).toBe(1);
      expect(await removalRecord(due.userId)).toBe(1);

      // The second run over the identical window is observably a no-op, and adds
      // no evidence at all.
      const secondBatch = randomUUID();
      const second = await sweepRetention(worker, {
        now,
        batch: 50,
        batchId: secondBatch,
      });
      expect(second).toMatchObject({
        profilesClosed: 0,
        accessLog: 0,
        auditEvents: 0,
        noop: true,
      });
      expect(
        (
          await admin.query(
            'SELECT count(*)::int AS total FROM retention_reconciliation WHERE batch_id = $1',
            [secondBatch],
          )
        ).rows[0].total,
      ).toBe(0);
      expect(await removalRecord(due.userId)).toBe(1);
      expect(await auditCount(due.userId, 'privacy.profile.closed')).toBe(1);
    }, 240000);

    it('is concurrency-safe: two simultaneous runs close a profile once', async () => {
      const recorder = await actor('Synthetic discussion recorder');
      const anchor = new Date('2026-06-01T12:00:00.000Z');
      const due = await evaluator(
        'Synthetic evaluator for the race',
        new Date(anchor.getTime() - 45 * day),
        recorder,
      );

      // Two real connections running the same window at the same time. Neither
      // deadlocks: each claims `evaluator_profile` with the conditional
      // `UPDATE ... WHERE removed_at IS NULL` first, so the loser blocks on that
      // row, sees zero rows returned, and never reaches the access transition or
      // writes an acknowledgement.
      const [left, right] = await Promise.all([
        sweepRetention(worker, { now: anchor, batch: 50 }),
        sweepRetention(worker, { now: anchor, batch: 50 }),
      ]);
      expect(left.profilesClosed + right.profilesClosed).toBe(1);
      expect([left.noop, right.noop]).toContain(true);
      expect(left.batchId).not.toBe(right.batchId);
      expect((await accountStatus(due.userId)).status).toBe('CLOSED');
      expect(await removalRecord(due.userId)).toBe(1);
      expect(await auditCount(due.userId, 'privacy.profile.closed')).toBe(1);
    }, 240000);

    it('applies each named period just inside and just outside its boundary', async () => {
      const now = new Date('2026-09-01T00:00:00.000Z');
      const periods = {
        'access-log': 14,
        'audit-event': 90,
        transient: 7,
      } as const;

      // Each category gets one row exactly one day *inside* its period and one
      // exactly one day *outside*. Only the outside row may be reclaimed.
      const ids: Record<string, { in: string; out: string }> = {};
      for (const [name, days] of Object.entries(periods)) {
        const at = (offset: number) =>
          new Date(now.getTime() - (days + offset) * day);
        const row = { in: randomUUID(), out: randomUUID() };
        ids[name] = row;
        if (name === 'access-log') {
          await admin.query(
            `INSERT INTO access_log(id, method, route_class, created_at) VALUES
               ($1,'GET','privacy',$2), ($3,'GET','privacy',$4)`,
            [row.in, at(-1), row.out, at(1)],
          );
        } else if (name === 'audit-event') {
          await admin.query(
            `INSERT INTO audit_event(id, action, correlation_id, outcome, created_at) VALUES
               ($1,'synthetic.boundary.inside',gen_random_uuid(),'success',$2),
               ($3,'synthetic.boundary.outside',gen_random_uuid(),'success',$4)`,
            [row.in, at(-1), row.out, at(1)],
          );
        } else {
          const owner = await seedAccount(admin, {
            displayName: 'Synthetic boundary token owner',
          });
          // A token is reclaimable once its expiry is past the transient bound, so
          // the *expiry* instant is what puts the row on either side. Each row is
          // created one hour before its own expiry, because
          // `action_token_expiry` requires `expires_at > created_at`: a token that
          // expired before it was issued is not a shape the system can produce.
          const issued = (offset: number) =>
            new Date(at(offset).getTime() - 60 * 60 * 1000);
          await admin.query(
            `INSERT INTO action_token(
               id, user_id, purpose, token_hash, created_at, expires_at)
             VALUES ($1,$3,'PASSWORD_RESET',$4,$5,$6),
               ($2,$3,'PASSWORD_RESET',$7,$8,$9)`,
            [
              row.in,
              row.out,
              owner.userId,
              tokenDigest(randomBytes(32).toString('base64url')),
              issued(-1),
              at(-1),
              tokenDigest(randomBytes(32).toString('base64url')),
              issued(1),
              at(1),
            ],
          );
        }
      }

      const recorder = await actor('Synthetic discussion recorder');
      const dueProfile = await evaluator(
        'Synthetic boundary evaluator outside',
        new Date(now.getTime() - 31 * day),
        recorder,
      );
      const liveProfile = await evaluator(
        'Synthetic boundary evaluator inside',
        new Date(now.getTime() - 29 * day),
        recorder,
      );
      // A profile exactly at its boundary is lapsed, matching the sweep's `<=`.
      const onBoundary = await evaluator(
        'Synthetic boundary evaluator exactly due',
        new Date(now.getTime() - 30 * day),
        recorder,
      );

      const summary = await sweepRetention(worker, { now, batch: 100 });
      expect(summary.profilesClosed).toBe(2);
      // Keyed on the row identity, not `target_id`: a boundary row is a technical
      // reclamation and is not attributed to any account.
      expect(await exists('audit_event', ids['audit-event']!.out)).toBe(false);
      expect(await exists('audit_event', ids['audit-event']!.in)).toBe(true);
      expect(await exists('access_log', ids['access-log']!.out)).toBe(false);
      expect(await exists('access_log', ids['access-log']!.in)).toBe(true);
      expect(await exists('action_token', ids.transient!.out)).toBe(false);
      expect(await exists('action_token', ids.transient!.in)).toBe(true);
      expect((await accountStatus(dueProfile.userId)).status).toBe('CLOSED');
      expect((await accountStatus(onBoundary.userId)).status).toBe('CLOSED');
      expect((await accountStatus(liveProfile.userId)).status).toBe('ACTIVE');

      // The boundary is not only the sweep's arithmetic: the database guard
      // refuses the same deletion one day inside the period, with the clock pinned
      // to the same instant. A sweep that computed `>` where the guard computed
      // `>=` would show up here as a silent extra deletion.
      //
      // The pin is session-scoped because each statement below is its own
      // implicit transaction; it is cleared again in `finally` so the pinned
      // instant cannot leak onto this pooled connection and decide a later case.
      const guard = await admin.connect();
      try {
        await pinRetentionClock(guard, now);
        await expect(
          guard.query('DELETE FROM access_log WHERE id = $1', [
            ids['access-log']!.in,
          ]),
        ).rejects.toThrow(/retained for the configured period/);
        await expect(
          guard.query('DELETE FROM audit_event WHERE id = $1', [
            ids['audit-event']!.in,
          ]),
        ).rejects.toThrow(/retained for the configured period/);
        await expect(
          guard.query('DELETE FROM action_token WHERE id = $1', [
            ids.transient!.in,
          ]),
        ).rejects.toThrow(/not reclaimable/);
      } finally {
        await guard.query('RESET aegis.retention_now').catch(() => undefined);
        guard.release();
      }
    }, 240000);

    it('reclaims only an expired token that no notification references', async () => {
      const owner = await seedAccount(admin, {
        displayName: 'Synthetic referenced token owner',
      });
      const now = new Date('2026-09-01T00:00:00.000Z');
      const expired = new Date(now.getTime() - 30 * day);

      // An expired token that still has a notification naming it is retained: the
      // guard, not the sweep's ordering, is what protects the reference.
      const referenced = randomUUID();
      await admin.query(
        `INSERT INTO action_token(
           id, user_id, purpose, token_hash, created_at, expires_at)
         VALUES ($1,$2,'PASSWORD_RESET',$3,$4,$5)`,
        [
          referenced,
          owner.userId,
          tokenDigest(randomBytes(32).toString('base64url')),
          new Date(expired.getTime() - day),
          expired,
        ],
      );
      await admin.query(
        `INSERT INTO notification(id, user_id, kind, token_id, secret_purpose, status,
           next_attempt_at, finished_at, dedupe_key)
         VALUES (gen_random_uuid(),$1,'recovery-link',$2,'recovery','expired',$3,$4,$5)`,
        [
          owner.userId,
          referenced,
          // `finished_at` is the notification's own lifecycle instant, and the
          // notification suites reclaim finished rows by it. This fixture exists
          // to pin a *token* reference, so it is finished "now": leaving it
          // backdated would make a later suite's retention window reclaim this
          // case's innocent row and write an audit entry that belongs to no test.
          new Date(),
          new Date(),
          `synthetic:${referenced}`,
        ],
      );
      await expect(
        admin.query('DELETE FROM action_token WHERE id = $1', [referenced]),
      ).rejects.toThrow(/referenced by a notification/);

      const summary = await sweepRetention(worker, { now, batch: 50 });
      expect(await exists('action_token', referenced)).toBe(true);
      expect(summary.actionTokens).toBe(0);
    }, 240000);

    // Throttle buckets are keyed by source and account, so a spraying source
    // leaves rows behind; the sweep must reclaim them once they expire (#31).
    it('reclaims expired throttle buckets and keeps live ones', async () => {
      const expired = randomBytes(32).toString('hex');
      const live = randomBytes(32).toString('hex');
      await admin.query(
        "INSERT INTO identity_attempt (bucket, attempts, expires_at) VALUES ($1, 31, clock_timestamp() - interval '1 minute'), ($2, 31, clock_timestamp() + interval '10 minutes')",
        [expired, live],
      );
      const summary = await sweepRetention(worker, { batch: 50 });
      expect(summary.identityAttempts).toBeGreaterThanOrEqual(1);
      expect(summary.noop).toBe(false);
      const left = await admin.query(
        'SELECT bucket FROM identity_attempt WHERE bucket = ANY($1::text[])',
        [[expired, live]],
      );
      expect(left.rows.map((row) => row.bucket)).toEqual([live]);
      await admin.query('DELETE FROM identity_attempt WHERE bucket = $1', [
        live,
      ]);
    }, 240000);

    it('never deletes academic history, an account or a published revision', async () => {
      const officer = await auditor();
      const subject = await actor('Synthetic retained-history subject');
      const author = await actor('Synthetic retained-history author');
      const history = await seedRetainedHistory(subject, author, officer);

      // A whole academic year past every configured period. Only the schema owner
      // may move the retention clock forwards (#44, F22).
      await sweepRetention(admin, {
        now: new Date(Date.now() + 400 * day),
        batch: 100,
      });

      expect(
        (
          await admin.query(
            'SELECT count(*)::int AS total FROM grade_publication WHERE assignment_id = $1',
            [history.assignmentId],
          )
        ).rows[0].total,
      ).toBe(2);
      expect(await exists('grade_amendment', history.amendmentId)).toBe(true);
      expect(await exists('enrollment', history.enrollmentId)).toBe(true);
      expect(await exists('user_account', subject.userId)).toBe(true);
      expect(await exists('person', subject.personId)).toBe(true);
      // Retention did not close an ordinary account that has no evaluator profile
      // and no recorded final discussion.
      expect((await accountStatus(subject.userId)).status).not.toBe('CLOSED');
    }, 240000);

    it('refuses retention changes without the exact grant, MFA and CSRF', async () => {
      const limited = await auditor(['privacy.record', 'privacy.read']);
      const target = await seedAccount(admin, {
        displayName: 'Synthetic retention extension target',
      });

      // A reader without `retention.operate` cannot extend or operate the sweep.
      expect(
        (
          await limited.post('/api/privacy/retention/extensions', {
            accountEmail: target.email,
            extendedUntil: new Date(Date.now() + 40 * day).toISOString(),
            reason: 'APPEAL_WINDOW',
          })
        ).status,
      ).toBe(403);
      expect(
        (await limited.post('/api/privacy/retention/run', { batch: 10 }))
          .status,
      ).toBe(403);
      // A reviewer who holds `privacy.review` but not `privacy.record` cannot
      // start an evaluator clock: recording a discussion is a recording act.
      const reviewer = await reviewerOnly();
      expect(
        (
          await reviewer.post('/api/privacy/profiles/discussion', {
            accountEmail: target.email,
            finalDiscussionAt: new Date().toISOString(),
          })
        ).status,
      ).toBe(403);

      const officer = await auditor();
      const status = await officer.get('/api/privacy/retention');
      expect(status.status).toBe(200);
      expect(status.body.periods).toEqual({
        'access-log': 14,
        'audit-event': 90,
        'evaluator-profile': 30,
        transient: 7,
      });
      expect(status.body.syntheticOnly).toBe(true);
      expect(JSON.stringify(status.body.evidence)).not.toContain(target.email);

      // Configuration cannot be lengthened or deleted.
      await expect(
        admin.query(
          "UPDATE retention_setting SET days = 31 WHERE name = 'evaluator-profile'",
        ),
      ).rejects.toThrow(/violates|check constraint/i);
      await expect(
        admin.query("DELETE FROM retention_setting WHERE name = 'access-log'"),
      ).rejects.toThrow(/cannot be deleted/);

      const csrf = (await officer.browser.get('/api/auth/csrf')).body.csrfToken;
      expect(
        (
          await officer.browser
            .post('/api/privacy/retention/run')
            .set('origin', 'http://127.0.0.1:3999')
            .set('x-csrf-token', csrf)
            .send({ batch: 10 })
        ).status,
      ).toBe(403);
      expect(
        (
          await officer.browser
            .post('/api/privacy/retention/run')
            .set('origin', origin)
            .send({ batch: 10 })
        ).status,
      ).toBe(403);
      // Strict body: an extra field is a refusal, not an ignored option.
      expect(
        (
          await officer.post('/api/privacy/retention/run', {
            batch: 10,
            dryRun: true,
          })
        ).status,
      ).toBe(400);
    }, 240000);

    it('runs the same bounded sweep from the operator route', async () => {
      const officer = await auditor();
      const recorder = await actor('Synthetic discussion recorder');
      const due = await evaluator(
        'Synthetic operator-swept evaluator',
        new Date(Date.now() - 40 * day),
        recorder,
      );

      const run = await officer.post('/api/privacy/retention/run', {
        batch: 20,
      });
      expect(run.status).toBe(201);
      expect(run.body).toMatchObject({ profilesClosed: 1, noop: false });
      expect(typeof run.body.batchId).toBe('string');
      expect(run.body.periods['evaluator-profile']).toBe(30);
      expect(run.body.filesErased).toBeGreaterThanOrEqual(0);
      expect((await accountStatus(due.userId)).status).toBe('CLOSED');

      // The operator trigger is audited separately from the batch it describes,
      // because the sweep has already committed when it is written.
      const operated = (
        await admin.query(
          `SELECT outcome FROM audit_event
           WHERE action = 'retention.operated' AND target_id = $1`,
          [run.body.batchId],
        )
      ).rows as { outcome: string }[];
      expect(operated).toHaveLength(1);
      expect(operated[0]!.outcome).toBe('success');

      // A second press over the same window is observably a no-op and is still
      // recorded as an operator action.
      const again = await officer.post('/api/privacy/retention/run', {
        batch: 20,
      });
      expect(again.status).toBe(201);
      expect(again.body).toMatchObject({ profilesClosed: 0, noop: true });
    }, 240000);
  });
});
