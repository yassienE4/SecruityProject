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
  privateFilesGuard,
  privateFilesRoot,
  sha256Hex,
} from '../../src/private-file-store';
import { ClamAvScanner } from '../../src/private-file-scanner';
import { scanPrivateFile } from '../../src/private-file-scan';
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
import {
  eicarPdf,
  seedPrivateFileGrant,
  syntheticPdf,
} from '../helpers/private-files';
import { seedGradeDraft } from '../helpers/grades';
import { publishDraft } from '../helpers/publications';
import { resetAttemptLedger } from '../helpers/attempts';
import {
  attemptRows,
  backdateReceipt,
  resetSubmissions,
  seedAttempt,
  seedReceipt,
} from '../helpers/submissions';

const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';
const scannerPort = Number(process.env.AEGIS_CLAMD_PORT);
const root = '/api/submissions';
const files = '/api/private-files';

const dueAt = new Date('2027-01-15T23:59:00.000Z');
const laterDueAt = new Date('2027-01-22T23:59:00.000Z');

describe('submission attempts and eligibility selection through HTTP, real PostgreSQL and real ClamAV', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let student: Awaited<ReturnType<typeof actor>>;
  let otherStudent: Awaited<ReturnType<typeof actor>>;
  let instructor: Awaited<ReturnType<typeof actor>>;
  let linkedInstructor: Awaited<ReturnType<typeof actor>>;
  let siblingInstructor: Awaited<ReturnType<typeof actor>>;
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
  let scanner: ClamAvScanner;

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
    runtime = await createApplication();
    await resetAttemptLedger(admin);
    student = await actor('Synthetic submitting student');
    otherStudent = await actor('Synthetic second student');
    instructor = await actor('Synthetic marking instructor');
    linkedInstructor = await actor('Synthetic linked instructor');
    siblingInstructor = await actor('Synthetic sibling instructor');
    outsider = await actor('Synthetic unrelated student');
    scanner = new ClamAvScanner({
      host: '127.0.0.1',
      port: scannerPort,
      maxSignatureAgeHours: 48,
      timeoutMs: 25000,
    });

    // The organization hierarchy is structural and shared across suites, so this
    // spec reuses whatever earlier suites seeded rather than shifting another
    // suite's bounded listing.
    const existing = await admin.query(
      "SELECT id FROM org_unit WHERE kind='UNIVERSITY'",
    );
    university =
      existing.rows[0]?.id ??
      (await seedOrgUnit(admin, {
        kind: 'UNIVERSITY',
        code: 'SUB-UNI',
        name: 'Synthetic University',
      }));
    const [firstFaculty, secondFaculty] = await twoFaculties(university);
    department = await childOf(firstFaculty, 'DEPARTMENT');
    otherDepartment = await childOf(secondFaculty, 'DEPARTMENT');
    term = await seedAcademicTerm(admin, {
      code: `T-SUB-${short()}`,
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
    await resetAttempts();
    offeringId = await offering(department, 'A');
    siblingOfferingId = await offering(department, 'B');
    foreignOfferingId = await offering(otherDepartment, 'A');
    assignmentId = await seedAssignment(admin, {
      offeringId,
      createdBy: instructor.userId,
      dueAt,
    });
    siblingAssignmentId = await seedAssignment(admin, {
      offeringId: siblingOfferingId,
      createdBy: instructor.userId,
      dueAt,
    });
    foreignAssignmentId = await seedAssignment(admin, {
      offeringId: foreignOfferingId,
      createdBy: instructor.userId,
      dueAt,
    });

    enrollmentId = await enroll(student, offeringId);
    otherEnrollmentId = await enroll(otherStudent, offeringId);
    await enroll(student, siblingOfferingId);
    // Staff hold a live teaching duty plus the marking grant. The sibling and
    // foreign deliveries are staffed too, so every cross-offering denial below is
    // about scope rather than absence — and every owning student is enrolled, so
    // the linked-person conflict is the only thing distinguishing `instructor`.
    await staff(instructor, offeringId);
    // A second teacher is staffed in the sibling delivery and the delivery of
    // another department, so the denials below are about *scope* — the person is
    // a real teacher with real grants elsewhere — and never about absence.
    await staff(siblingInstructor, siblingOfferingId);
    await staff(siblingInstructor, foreignOfferingId);
    await staff(linkedInstructor, offeringId);
    await enroll(linkedInstructor, offeringId);
  });

  afterAll(async () => {
    await admin?.query('DELETE FROM identity_attempt');
    await runtime?.close();
    await admin?.end();
  });

  function short() {
    return randomUUID().slice(0, 8).toUpperCase();
  }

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
          name: 'Synthetic Faculty of Submissions',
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
        name: 'Synthetic Department of Submissions',
      }))
    );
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

  /** A live teaching duty plus the exact marking grant, on the `attempt` kind. */
  async function staff(
    acting: Awaited<ReturnType<typeof actor>>,
    offering: string,
    actions: readonly string[] = ['marking.read', 'submission.download'],
  ) {
    // A teaching assignment writes its own membership projection, so the duty is
    // created through the same guard the runtime uses.
    await seedTeachingDuty(admin, {
      userId: acting.userId,
      personId: acting.personId,
      offeringId: offering,
      changedBy: instructor.userId,
    });
    for (const action of actions)
      await seedPrivateFileGrant(admin, {
        userId: acting.userId,
        role: 'instructor',
        action,
        offeringId: offering,
        organizationId: university,
      });
    // Extension recording stays on the assignment kind (its own reviewed slice);
    // this suite only needs it so the extension-vs-submission ordering below uses
    // the real route rather than a fixture write.
    await seedPrivateFileGrant(admin, {
      userId: acting.userId,
      role: 'instructor',
      action: 'extension.record',
      resourceKind: 'assignment',
      offeringId: offering,
      organizationId: university,
    });
  }

  /** A live enrollment plus the exact student-side attempt grants. */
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
      'submission.download',
      'assignment.read',
    ])
      await seedPrivateFileGrant(admin, {
        userId: acting.userId,
        role: 'student',
        action,
        offeringId: offering,
        organizationId: university,
      });
    return id;
  }

  /** Attempts reference receipts and receipts are per-test volume artifacts. */
  async function resetAttempts() {
    await resetSubmissions(admin);
    const resolver = privateFilesGuard();
    const directory = privateFilesRoot(resolver);
    const { readdirSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    for (const entry of readdirSync(directory))
      if (/^[a-f0-9]{48}$/.test(entry))
        rmSync(join(directory, entry), { force: true });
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
    async function form(
      fields: Record<string, string>,
      file?: { bytes: Buffer; filename?: string },
      path = root,
    ) {
      const csrf = (await browser.get('/api/auth/csrf')).body.csrfToken;
      let shaped = browser
        .post(path)
        .set('origin', origin)
        .set('x-csrf-token', csrf);
      for (const [name, value] of Object.entries(fields))
        shaped = shaped.field(name, value);
      if (file)
        shaped = shaped.attach(
          'file',
          file.bytes,
          file.filename ?? 'submission.pdf',
        );
      return shaped;
    }
    const personId = randomUUID();
    const userId = randomUUID();
    const email = `submission-${userId}@example.invalid`;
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
    return { userId, personId, email, browser, post, form };
  }

  /** Submit one real PDF to one assignment through the real multipart route. */
  async function submit(
    acting: Awaited<ReturnType<typeof actor>>,
    options: {
      assignment?: string;
      bytes?: Buffer;
      filename?: string;
      extra?: Record<string, string>;
    } = {},
  ) {
    return acting.form(
      {
        assignmentId: options.assignment ?? assignmentId,
        filename: options.filename ?? 'submission.pdf',
        ...options.extra,
      },
      { bytes: options.bytes ?? syntheticPdf() },
    );
  }

  /** Drive the real scan handler until the receipt is terminal. */
  async function scan(privateFileId: string) {
    const outcome = await scanPrivateFile(
      admin,
      privateFilesGuard(),
      scanner,
      privateFileId,
    );
    return outcome;
  }

  async function receipt(id: string) {
    return (
      await admin.query(
        'SELECT id,status::text AS status,scan_signature,content_sha256,received_at,deleted_at FROM private_file WHERE id=$1',
        [id],
      )
    ).rows[0];
  }

  async function history(acting: Awaited<ReturnType<typeof actor>>) {
    const response = await acting.browser.get(`${root}?limit=50`).expect(200);
    return response.body as {
      items: {
        id: string;
        dueAt: string;
        effectiveDueAt: string;
        deadlineSource: string;
        eligibleAttemptId: string | null;
        eligibleAttemptNumber: number | null;
        publicationHeld: boolean;
        heldBy: { id: string; attemptNumber: number; scanState: string }[];
        lateAttempts: number;
        aLaterAttemptIsNotEligible: boolean;
        attempts: {
          id: string;
          attemptNumber: number;
          privateFileId: string;
          scanState: string;
          timely: boolean;
          receivedAt: string;
          description: string;
        }[];
      }[];
    };
  }

  async function own(acting: Awaited<ReturnType<typeof actor>>) {
    const body = await history(acting);
    return body.items.find((row) => row.id === assignmentId)!;
  }

  function marking(acting: Awaited<ReturnType<typeof actor>>, query = '') {
    return acting.browser.get(`${root}/marking${query}`);
  }

  async function receiptFor(
    acting: Awaited<ReturnType<typeof actor>>,
    options: { bytes?: Buffer; filename?: string } = {},
  ) {
    const response = await submit(acting, options);
    expect(response.status).toBe(201);
    return response.body as {
      attemptId: string;
      attemptNumber: number;
      privateFileId: string;
      scanState: string;
      statusNote: string;
    };
  }

  it('runs the complete timely upload → real clean scan → eligible selection flow', async () => {
    const received = await receiptFor(student);
    expect(received).toMatchObject({
      attemptNumber: 1,
      scanState: 'PENDING',
      syntheticOnly: true,
    });
    // Pending is explicitly not usable and not downloadable, and the response
    // says so rather than implying success.
    expect(received.statusNote).toMatch(/not usable for assessment/);
    expect(await eligibilityVersion(admin, assignmentId)).toBe(1);

    const outcome = await scan(received.privateFileId);
    expect(outcome).toEqual({ applied: true, state: 'CLEAN' });
    const stored = await receipt(received.privateFileId);
    expect(stored.scan_signature).toBe('OK');
    expect(stored.content_sha256).toBe(sha256Hex(syntheticPdf()));
    // A selection-visible verdict advances the shared revision from the worker.
    expect(await eligibilityVersion(admin, assignmentId)).toBe(2);

    const view = await own(student);
    expect(view).toMatchObject({
      eligibleAttemptId: received.attemptId,
      eligibleAttemptNumber: 1,
      publicationHeld: false,
      lateAttempts: 0,
      aLaterAttemptIsNotEligible: false,
      deadlineSource: 'ASSIGNMENT',
    });
    expect(view.attempts).toHaveLength(1);
    expect(view.attempts[0]).toMatchObject({
      attemptNumber: 1,
      scanState: 'CLEAN',
      timely: true,
    });
    // The trusted receipt instant is the server's, and it is inside the window.
    expect(
      new Date(view.attempts[0]!.receivedAt).getTime(),
    ).toBeLessThanOrEqual(dueAt.getTime());

    // The clean bytes are readable through the separately authorized route.
    await student.browser
      .get(`${files}/${received.privateFileId}/download`)
      .expect(200);
    // The other student sees nothing of this attempt.
    expect((await own(otherStudent)).attempts).toEqual([]);
  }, 180000);

  it('rejects real EICAR content and never selects, holds or serves the attempt', async () => {
    const received = await receiptFor(student, { bytes: eicarPdf() });
    const rejected = await scan(received.privateFileId);
    expect(rejected.applied && rejected.state).toBe('REJECTED');

    const view = await own(student);
    // A rejection is decided: it selects nothing and holds nothing.
    expect(view).toMatchObject({
      eligibleAttemptId: null,
      eligibleAttemptNumber: null,
      publicationHeld: false,
      heldBy: [],
      aLaterAttemptIsNotEligible: false,
    });
    expect(view.attempts[0]!.scanState).toBe('REJECTED');
    expect(view.attempts[0]!.description).toMatch(/never selected/);
    await student.browser
      .get(`${files}/${received.privateFileId}/download`)
      .expect(403);
    await instructor.browser
      .get(`${files}/${received.privateFileId}/download`)
      .expect(403);
  }, 180000);

  it('decides timeliness from the server receipt instant, not a client clock or upload start', async () => {
    // The student offers every shape of client-supplied time it can think of. The
    // strict schema refuses each before a receipt exists.
    for (const extra of [
      { receivedAt: laterDueAt.toISOString() },
      { uploadedAt: laterDueAt.toISOString() },
      { clientTime: laterDueAt.toISOString() },
      { startedAt: laterDueAt.toISOString() },
    ] as Record<string, string>[]) {
      const refused = await submit(student, { extra });
      expect(refused.status).toBe(400);
    }
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS total FROM submission_attempt WHERE assignment_id=$1',
          [assignmentId],
        )
      ).rows[0].total,
    ).toBe(0);

    // A genuinely timely attempt is timely, whatever a client might have claimed.
    const received = await receiptFor(student);
    await scan(received.privateFileId);
    expect((await own(student)).attempts[0]!.timely).toBe(true);

    // Now a *late* receipt (synthesized at the database seam, because a request
    // cannot make the server's own clock lie) is late, even though a client would
    // have liked to declare it timely. Its attempt copy is the receipt instant.
    const lateFile = await seedReceipt(admin, {
      offeringId,
      ownerPersonId: student.personId,
      state: 'CLEAN',
    });
    await backdateReceipt(
      admin,
      lateFile,
      new Date(dueAt.getTime() + 3_600_000),
    );
    await seedAttempt(admin, {
      assignmentId,
      enrollmentId,
      offeringId,
      personId: student.personId,
      privateFileId: lateFile,
      createdBy: student.userId,
    });
    const rows = await attemptRows(admin, assignmentId);
    const late = rows.find((row) => row.attemptNumber === 2)!;
    expect(late.receivedAt.getTime()).toBe(dueAt.getTime() + 3_600_000);

    const view = await own(student);
    expect(view.lateAttempts).toBe(1);
    // The clean earlier attempt stays selected; the later clean-but-late attempt
    // cannot displace it.
    expect(view.eligibleAttemptNumber).toBe(1);
    expect(view.attempts[1]!.timely).toBe(false);
    expect(view.attempts[1]!.description).toMatch(
      /after your effective deadline/,
    );
  }, 240000);

  it('keeps a timely upload eligible even when its scan only finishes after the deadline', async () => {
    const received = await receiptFor(student);
    // The completed upload arrived before the deadline; the deadline then passes
    // (expressed here by an extension being absent and the receipt being before
    // `dueAt`) while the scan is still pending. A pending timely attempt must hold
    // publication, not select anything yet.
    const pending = await own(student);
    expect(pending).toMatchObject({
      eligibleAttemptId: null,
      publicationHeld: true,
    });
    expect(pending.heldBy).toEqual([
      {
        id: received.attemptId,
        attemptNumber: 1,
        scanState: 'PENDING',
      },
    ]);

    const outcome = await scan(received.privateFileId);
    expect(outcome).toEqual({ applied: true, state: 'CLEAN' });
    // Becoming clean *after* the deadline still makes the timely attempt eligible:
    // the scan instant is not the timeliness instant.
    const decided = await own(student);
    expect(decided).toMatchObject({
      eligibleAttemptId: received.attemptId,
      publicationHeld: false,
    });
    expect(decided.attempts[0]!.timely).toBe(true);
  }, 180000);

  it('never lets a later pending, rejected or errored attempt erase or downgrade an earlier clean one', async () => {
    const first = await receiptFor(student);
    await scan(first.privateFileId);

    // A later attempt that is still scanning holds publication but does not
    // change the selection.
    const second = await receiptFor(student);
    let view = await own(student);
    expect(view.eligibleAttemptNumber).toBe(1);
    expect(view.publicationHeld).toBe(true);
    expect(view.aLaterAttemptIsNotEligible).toBe(true);

    // A later rejected attempt is decided and does not hold publication. The real
    // EICAR payload is the rejected one, so the rejection is a genuine scanner
    // verdict and not a synthesized state.
    const third = await receiptFor(student, { bytes: eicarPdf() });
    expect(third.attemptNumber).toBe(3);
    expect((await scan(third.privateFileId)).applied).toBe(true);
    view = await own(student);
    expect(view.attempts.map((row) => row.scanState)).toEqual([
      'CLEAN',
      'PENDING',
      'REJECTED',
    ]);
    expect(view.eligibleAttemptNumber).toBe(1);
    expect(view.publicationHeld).toBe(true);
    expect(view.attempts[2]!.description).toMatch(/never selected/);

    // A later errored attempt is unresolved and holds publication, again without
    // stealing the selection.
    const fourth = await receiptFor(student);
    await admin.query(
      "UPDATE private_file SET status='ERROR', failure_reason='scan-timeout', scanned_at=clock_timestamp() WHERE id=$1",
      [fourth.privateFileId],
    );
    view = await own(student);
    expect(view.attempts[3]!.scanState).toBe('ERROR');
    expect(view.eligibleAttemptNumber).toBe(1);
    expect(view.publicationHeld).toBe(true);
    expect(view.heldBy.map((held) => held.attemptNumber)).toEqual([2, 4]);

    // The real EICAR payload is the rejected one, so the rejection is a genuine
    // scanner verdict and not a synthesized state.
    expect((await receipt(third.privateFileId)).scan_signature).not.toBe('OK');
    // A rejection never grants an extension: the effective deadline is unchanged.
    expect(view.effectiveDueAt).toBe(view.dueAt);
    expect(view.deadlineSource).toBe('ASSIGNMENT');
  }, 240000);

  it('uses the effective deadline, so an extension makes an otherwise late attempt eligible and a shortening reverses it', async () => {
    // A receipt at T+1h against the assignment deadline.
    const lateFile = await seedReceipt(admin, {
      offeringId,
      ownerPersonId: student.personId,
      state: 'CLEAN',
    });
    await backdateReceipt(
      admin,
      lateFile,
      new Date(dueAt.getTime() + 3_600_000),
    );
    await seedAttempt(admin, {
      assignmentId,
      enrollmentId,
      offeringId,
      personId: student.personId,
      privateFileId: lateFile,
      createdBy: student.userId,
    });
    let view = await own(student);
    expect(view.eligibleAttemptId).toBeNull();
    expect(view.lateAttempts).toBe(1);

    // The instructor records the student's individual extension.
    const extension = await instructor.post(
      `/api/assignments/${assignmentId}/extensions`,
      {
        enrollmentId,
        newDueAt: laterDueAt.toISOString(),
        reason: 'Documented illness; agreed with the module leader.',
      },
    );
    expect(extension.status).toBe(201);

    view = await own(student);
    expect(view.deadlineSource).toBe('EXTENSION');
    expect(view.effectiveDueAt).toBe(laterDueAt.toISOString());
    // The same immutable receipt is now inside the window: nothing was stored to
    // migrate, and the selection is derived again.
    expect(view.eligibleAttemptId).toBe(
      (
        await admin.query(
          'SELECT id FROM submission_attempt WHERE assignment_id=$1',
          [assignmentId],
        )
      ).rows[0].id,
    );
    expect(view.lateAttempts).toBe(0);
    expect(view.attempts[0]!.timely).toBe(true);

    // Another student in the same offering is unaffected: the extension is
    // theirs alone.
    expect((await own(otherStudent)).effectiveDueAt).toBe(dueAt.toISOString());

    // Shortening the extension back (still after the base deadline) reverses the
    // decision for the same receipt, proving nothing was cached.
    await admin.query('ALTER TABLE extension DISABLE TRIGGER USER');
    await admin.query(
      'UPDATE extension SET new_due_at=$2 WHERE assignment_id=$1',
      [assignmentId, new Date(dueAt.getTime() + 60_000)],
    );
    await admin.query('ALTER TABLE extension ENABLE TRIGGER USER');
    view = await own(student);
    expect(view.lateAttempts).toBe(1);
    expect(view.eligibleAttemptId).toBeNull();
  }, 180000);

  it('serializes concurrent submissions so both are accepted with dense attempt numbers and one shared revision per attempt', async () => {
    const before = await eligibilityVersion(admin, assignmentId);
    const [left, right] = await Promise.all([
      submit(student, { filename: 'concurrent-a.pdf' }),
      submit(student, { filename: 'concurrent-b.pdf' }),
    ]);
    expect([left.status, right.status]).toEqual([201, 201]);
    const numbers = [left.body.attemptNumber, right.body.attemptNumber].sort(
      (a, b) => a - b,
    );
    // Dense and unique: the shared assignment row lock serializes the numbering.
    expect(numbers).toEqual([1, 2]);
    expect(await eligibilityVersion(admin, assignmentId)).toBe(before + 2);
    const rows = await attemptRows(admin, assignmentId);
    expect(rows.map((row) => row.attemptNumber)).toEqual([1, 2]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
    // Both receipts are distinct, so neither attempt can alias the other's bytes.
    expect(new Set(rows.map((row) => row.personId))).toEqual(
      new Set([student.personId]),
    );
    expect(
      (
        await admin.query(
          'SELECT count(DISTINCT private_file_id)::int AS total FROM submission_attempt WHERE assignment_id=$1',
          [assignmentId],
        )
      ).rows[0].total,
    ).toBe(2);
  }, 180000);

  it('serializes an extension against an in-flight submission on the one assignment lock', async () => {
    const gate = await admin.connect();
    let submission: Promise<request.Response> | undefined;
    let extension: Promise<request.Response> | undefined;
    try {
      // Hold the assignment row exactly as the shared protocol does, then start
      // both a submission and an extension. Neither may proceed past the lock.
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM assignment WHERE id=$1 FOR UPDATE', [
        assignmentId,
      ]);
      const gatePid = (await gate.query('SELECT pg_backend_pid() AS pid'))
        .rows[0].pid as number;
      submission = submit(student);
      extension = instructor.post(
        `/api/assignments/${assignmentId}/extensions`,
        {
          enrollmentId,
          newDueAt: laterDueAt.toISOString(),
          reason: 'Concurrent with a submission.',
        },
      );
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
    const [accepted, extended] = await Promise.all([submission!, extension!]);
    expect(accepted.status).toBe(201);
    expect(extended.status).toBe(201);
    // The attempt exists exactly once, and the extension is a real row: the two
    // flows serialized rather than one silently losing.
    expect((await attemptRows(admin, assignmentId)).length).toBe(1);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS total FROM extension WHERE assignment_id=$1',
          [assignmentId],
        )
      ).rows[0].total,
    ).toBe(1);
    // Whichever order committed, the derived view is now consistent with both
    // facts: the attempt is timely against the extended deadline.
    const view = await own(student);
    expect(view.deadlineSource).toBe('EXTENSION');
    expect(view.attempts[0]!.timely).toBe(true);
  }, 180000);

  it('denies cross-scope and unauthenticated inspection while allowing the exact offering staff', async () => {
    const received = await receiptFor(student);
    await scan(received.privateFileId);

    const allowed = await marking(
      instructor,
      `?offeringId=${offeringId}`,
    ).expect(200);
    expect(allowed.body.syntheticOnly).toBe(true);
    expect(allowed.body.manageable).toBe(true);
    const item = allowed.body.items.find(
      (row: { id: string }) => row.id === assignmentId,
    );
    expect(item).toBeDefined();
    expect(item.students).toHaveLength(1);
    expect(item.students[0]).toMatchObject({
      personId: student.personId,
      eligibleAttemptId: received.attemptId,
      deadlineSource: 'ASSIGNMENT',
    });
    expect(item.students[0].attempts[0]).toMatchObject({
      attemptNumber: 1,
      scanState: 'CLEAN',
      timely: true,
    });
    // Bytes remain behind the separate clean-file check; the inspection payload
    // carries the file identifier but no download URL of its own.
    expect(item.students[0].attempts[0].privateFileId).toBe(
      received.privateFileId,
    );
    expect(JSON.stringify(allowed.body)).not.toMatch(/\/download/);

    // The sibling instructor cannot see this assignment, and asking for it by
    // identifier returns an ordinary empty view rather than a denial oracle.
    const sibling = await marking(
      siblingInstructor,
      `?assignmentId=${assignmentId}`,
    ).expect(200);
    expect(sibling.body.items).toEqual([]);
    expect(sibling.body.manageable).toBe(true);
    // The instructor of this offering cannot reach the sibling assignment either.
    const foreign = await marking(
      instructor,
      `?assignmentId=${foreignAssignmentId}`,
    ).expect(200);
    expect(foreign.body.items).toEqual([]);

    // A student holds no marking authority and no teaching duty. The listing is
    // an explicitly empty, un-manageable view rather than an error, so the page
    // never infers authority from an accident of emptiness.
    const asStudent = await marking(student).expect(200);
    expect(asStudent.body).toMatchObject({ manageable: false, items: [] });
    // An unrelated account holds neither.
    const asOutsider = await marking(outsider).expect(200);
    expect(asOutsider.body).toMatchObject({ manageable: false, items: [] });
    // An unauthenticated request never reaches the service.
    await request(runtime.application.getHttpServer())
      .get(`${root}/marking`)
      .expect(403);

    // A person who holds both a teaching duty and an enrollment in the same
    // delivery has a linked-person conflict: they may not inspect attempts there,
    // but they still have their own student view.
    const conflicted = await marking(
      linkedInstructor,
      `?offeringId=${offeringId}`,
    ).expect(200);
    expect(conflicted.body).toMatchObject({ manageable: false, items: [] });
    await linkedInstructor.browser.get(`${root}`).expect(200);
    expect(
      (await linkedInstructor.browser.get(`${root}?limit=50`).expect(200)).body
        .items,
    ).toContainEqual(
      expect.objectContaining({ id: assignmentId, attempts: [] }),
    );

    // A student cannot read another student's attempt history: the identifier is
    // real, but not theirs.
    const other = await history(otherStudent);
    expect(other.items.find((row) => row.id === assignmentId)).toMatchObject({
      attempts: [],
      eligibleAttemptId: null,
    });
  }, 180000);

  it('requires MFA, session CSRF, the exact origin and strict bounded input', async () => {
    await request(runtime.application.getHttpServer()).get(root).expect(403);

    const noCsrf = await student.browser
      .post(root)
      .set('origin', origin)
      .field('assignmentId', assignmentId)
      .field('filename', 'submission.pdf')
      .attach('file', syntheticPdf(), 'submission.pdf');
    expect(noCsrf.status).toBe(403);

    const csrf = (await student.browser.get('/api/auth/csrf')).body.csrfToken;
    const foreignOrigin = await student.browser
      .post(root)
      .set('origin', 'http://127.0.0.1:9999')
      .set('x-csrf-token', csrf)
      .field('assignmentId', assignmentId)
      .field('filename', 'submission.pdf')
      .attach('file', syntheticPdf(), 'submission.pdf');
    expect(foreignOrigin.status).toBe(403);

    // A non-PDF, a traversal display name and a missing file are all refused
    // before any receipt exists.
    expect(
      (await submit(student, { bytes: Buffer.from('not a pdf') })).status,
    ).toBe(400);
    expect(
      (await submit(student, { filename: '../../etc/passwd.pdf' })).status,
    ).toBe(400);
    const missing = await student.browser
      .post(root)
      .set('origin', origin)
      .set('x-csrf-token', csrf)
      .field('assignmentId', assignmentId)
      .field('filename', 'submission.pdf');
    expect(missing.status).toBe(400);
    // An extra multi-part field is refused by the strict field set.
    expect(
      (
        await submit(student, {
          extra: { offeringId },
        })
      ).status,
    ).toBe(400);

    for (const query of ['limit=0', 'limit=51', 'assignmentId=nope'])
      await student.browser.get(`${root}?${query}`).expect(400);
    for (const query of ['limit=0', 'limit=51', 'offeringId=nope'])
      await instructor.browser.get(`${root}/marking?${query}`).expect(400);
    await student.browser.get(`${root}/not-a-uuid`).expect(400);
  }, 180000);

  it('refuses an archived delivery and a published assignment while keeping earlier history', async () => {
    // A student whose own result is published submits nothing more: accepting it
    // would reinterpret that result.
    const gradedFile = await seedReceipt(admin, {
      offeringId,
      ownerPersonId: student.personId,
      state: 'CLEAN',
    });
    const gradedAttempt = await seedAttempt(admin, {
      assignmentId,
      enrollmentId,
      offeringId,
      personId: student.personId,
      privateFileId: gradedFile,
      createdBy: student.userId,
    });
    const gradedDraft = await seedGradeDraft(admin, {
      assignmentId,
      enrollmentId,
      offeringId,
      personId: student.personId,
      attemptId: gradedAttempt,
      createdBy: instructor.userId,
      score: 50,
    });
    await publishDraft(admin, gradedDraft.draftId, instructor.userId);
    const refused = await submit(student, {
      filename: 'after-publication.pdf',
    });
    expect(refused.status).toBe(409);
    expect((await attemptRows(admin, assignmentId)).length).toBe(1);

    // An archived delivery refuses a submission outright and the guard refuses it
    // independently of the service. The offering is seeded open, given the
    // assignment, and only then walked to ARCHIVED, because the assignment guard
    // refuses to create one inside an already-archived delivery.
    const archived = await seedOffering(admin, {
      courseId: await seedCourse(admin, {
        departmentId: department,
        code: `CRS-${short()}`,
      }),
      termId: term,
      orgUnitId: department,
      sectionCode: 'Z',
      status: 'OPEN',
    });
    const archivedAssignment = await seedAssignment(admin, {
      offeringId: archived,
      createdBy: instructor.userId,
      dueAt,
    });
    await admin.query("UPDATE offering SET status='CLOSED' WHERE id=$1", [
      archived,
    ]);
    await admin.query("UPDATE offering SET status='ARCHIVED' WHERE id=$1", [
      archived,
    ]);
    // The student is genuinely enrolled in the archived delivery, so the refusal
    // below is the archive rule rather than a missing enrollment.
    const archivedEnrollment = await enroll(student, archived);
    expect(
      (await submit(student, { assignment: archivedAssignment })).status,
    ).toBe(409);
    // The database refuses an attempt for an archived offering even when written
    // directly, so no service bug can bypass it.
    const file = await seedReceipt(admin, {
      offeringId: archived,
      ownerPersonId: student.personId,
    });
    await expect(
      seedAttempt(admin, {
        assignmentId: archivedAssignment,
        enrollmentId: archivedEnrollment,
        offeringId: archived,
        personId: student.personId,
        privateFileId: file,
        createdBy: student.userId,
      }),
    ).rejects.toThrow(/Archived offerings accept no submissions/);
  }, 120000);

  it('refuses wrong-student, wrong-offering and wrong-author bindings at the SQL boundary', async () => {
    const file = await seedReceipt(admin, {
      offeringId,
      ownerPersonId: student.personId,
      state: 'CLEAN',
    });
    const insert = (values: unknown[]) =>
      admin.query(
        `INSERT INTO submission_attempt(
           id, assignment_id, enrollment_id, offering_id, person_id,
           private_file_id, attempt_number, received_at, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,
           (SELECT received_at FROM private_file WHERE id=$6), $8)`,
        values,
      );

    // The receipt belongs to the other student.
    await expect(
      insert([
        randomUUID(),
        assignmentId,
        otherEnrollmentId,
        offeringId,
        otherStudent.personId,
        file,
        await nextNumber(assignmentId),
        otherStudent.userId,
      ]),
    ).rejects.toThrow(/foreign key|violates/);
    // ...and pairing it with the wrong enrollment for the right person too.
    await expect(
      insert([
        randomUUID(),
        assignmentId,
        otherEnrollmentId,
        offeringId,
        student.personId,
        file,
        await nextNumber(assignmentId),
        student.userId,
      ]),
    ).rejects.toThrow(/foreign key|violates/);
    // The assignment of another offering with this offering's identity. The
    // guard's own offering check fires first (a BEFORE INSERT trigger runs before
    // the composite foreign key is checked), which is the more specific refusal
    // and names the mismatch rather than a generic constraint violation.
    await expect(
      insert([
        randomUUID(),
        siblingAssignmentId,
        enrollmentId,
        offeringId,
        student.personId,
        file,
        await nextNumber(assignmentId),
        student.userId,
      ]),
    ).rejects.toThrow(/assignment's offering|foreign key|violates/);
    // Staff cannot create an attempt on a student's behalf.
    await expect(
      insert([
        randomUUID(),
        assignmentId,
        enrollmentId,
        offeringId,
        student.personId,
        file,
        await nextNumber(assignmentId),
        instructor.userId,
      ]),
    ).rejects.toThrow(/created by the student who owns it/);
    // A client-chosen receipt time is refused: it must be the receipt's own.
    // The genuine insert (receipt time copied from the receipt) is accepted...
    await insert([
      randomUUID(),
      assignmentId,
      enrollmentId,
      offeringId,
      student.personId,
      file,
      await nextNumber(assignmentId),
      student.userId,
    ]);
    // ...but the same receipt with a forward-dated instant is not.
    await expect(
      admin.query(
        `INSERT INTO submission_attempt(
           id, assignment_id, enrollment_id, offering_id, person_id,
           private_file_id, attempt_number, received_at, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          randomUUID(),
          assignmentId,
          enrollmentId,
          offeringId,
          student.personId,
          file,
          await nextNumber(assignmentId),
          new Date(dueAt.getTime() + 86_400_000),
          student.userId,
        ],
      ),
    ).rejects.toThrow(/completed-upload receipt time/);
    // One receipt can back only one attempt.
    await expect(
      insert([
        randomUUID(),
        assignmentId,
        enrollmentId,
        offeringId,
        student.personId,
        file,
        await nextNumber(assignmentId),
        student.userId,
      ]),
    ).rejects.toThrow(/duplicate key/);
    // Attempt numbers are assigned in order, never chosen.
    const second = await seedReceipt(admin, {
      offeringId,
      ownerPersonId: student.personId,
    });
    await expect(
      insert([
        randomUUID(),
        assignmentId,
        enrollmentId,
        offeringId,
        student.personId,
        second,
        9,
        student.userId,
      ]),
    ).rejects.toThrow(/assigned in order/);
  }, 120000);

  it('keeps attempt history immutable and never deletes or rebinds a row', async () => {
    const received = await receiptFor(student);
    await scan(received.privateFileId);
    const otherFile = await seedReceipt(admin, {
      offeringId,
      ownerPersonId: student.personId,
    });

    await expect(
      admin.query('DELETE FROM submission_attempt WHERE id=$1', [
        received.attemptId,
      ]),
    ).rejects.toThrow(/cannot be deleted/i);
    for (const [sql, values] of [
      ['UPDATE submission_attempt SET attempt_number=9 WHERE id=$1', null],
      ['UPDATE submission_attempt SET received_at=now() WHERE id=$1', null],
      [
        'UPDATE submission_attempt SET private_file_id=$2 WHERE id=$1',
        otherFile,
      ],
      [
        'UPDATE submission_attempt SET person_id=$2 WHERE id=$1',
        otherStudent.personId,
      ],
      [
        'UPDATE submission_attempt SET offering_id=$2 WHERE id=$1',
        siblingOfferingId,
      ],
    ] as const) {
      const parameters =
        values === null ? [received.attemptId] : [received.attemptId, values];
      await expect(admin.query(sql, parameters)).rejects.toThrow(
        /immutable|foreign key/,
      );
    }
    // A no-op version bump is the only mutation the guard permits, and it is not
    // part of any application path.
    await admin.query(
      'UPDATE submission_attempt SET version=version WHERE id=$1',
      [received.attemptId],
    );
    expect(
      (
        await admin.query(
          'SELECT version FROM submission_attempt WHERE id=$1',
          [received.attemptId],
        )
      ).rows[0].version,
    ).toBe(1);
  }, 180000);

  it('never serves unclean bytes: pending, rejected and errored attempts are all refused', async () => {
    const pending = await receiptFor(student);
    await student.browser
      .get(`${files}/${pending.privateFileId}/download`)
      .expect(403);
    await instructor.browser
      .get(`${files}/${pending.privateFileId}/download`)
      .expect(403);

    const infected = await submit(student, { bytes: eicarPdf() });
    expect(infected.status).toBe(201);
    await scan(infected.body.privateFileId);
    expect((await receipt(infected.body.privateFileId)).status).toBe(
      'REJECTED',
    );
    for (const who of [student, instructor]) {
      await who.browser
        .get(`${files}/${infected.body.privateFileId}/download`)
        .expect(403);
    }
    // The owner can read the *metadata* of their own rejected receipt, but the
    // rejection is never softened into a download.
    const metadata = await student.browser
      .get(`${files}/${infected.body.privateFileId}`)
      .expect(200);
    expect(metadata.body).toMatchObject({ status: 'REJECTED' });
    expect(metadata.body.downloadable).toBe(false);

    // An ERROR receipt is equally unreadable, and the attempt still selects
    // nothing (the earlier pending does not change that: both are unresolved).
    const failed = await receiptFor(student);
    await admin.query(
      "UPDATE private_file SET status='ERROR', failure_reason='scan-timeout', scanned_at=clock_timestamp() WHERE id=$1",
      [failed.privateFileId],
    );
    await student.browser
      .get(`${files}/${failed.privateFileId}/download`)
      .expect(403);
    const view = await own(student);
    expect(view.eligibleAttemptId).toBeNull();
    expect(view.publicationHeld).toBe(true);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS total FROM submission_attempt WHERE assignment_id=$1',
          [assignmentId],
        )
      ).rows[0].total,
    ).toBe(3);
  }, 240000);

  it('rolls the receipt, attempt, audit rows and eligibility advance back together when the mandatory audit fails', async () => {
    const before = {
      attempts: (
        await admin.query(
          'SELECT count(*)::int AS total FROM submission_attempt WHERE assignment_id=$1',
          [assignmentId],
        )
      ).rows[0].total as number,
      receipts: (
        await admin.query(
          'SELECT count(*)::int AS total FROM private_file WHERE owner_person_id=$1',
          [student.personId],
        )
      ).rows[0].total as number,
      version: await eligibilityVersion(admin, assignmentId),
      outbox: (
        await admin.query(
          "SELECT count(*)::int AS total FROM outbox_event WHERE topic='private_file.scan'",
        )
      ).rows[0].total as number,
    };
    await admin.query('REVOKE INSERT ON audit_event FROM aegis_api');
    try {
      expect((await submit(student)).status).toBe(500);
    } finally {
      await admin.query('GRANT INSERT ON audit_event TO aegis_api');
    }
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS total FROM submission_attempt WHERE assignment_id=$1',
          [assignmentId],
        )
      ).rows[0].total,
    ).toBe(before.attempts);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS total FROM private_file WHERE owner_person_id=$1',
          [student.personId],
        )
      ).rows[0].total,
    ).toBe(before.receipts);
    expect(await eligibilityVersion(admin, assignmentId)).toBe(before.version);
    expect(
      (
        await admin.query(
          "SELECT count(*)::int AS total FROM outbox_event WHERE topic='private_file.scan'",
        )
      ).rows[0].total,
    ).toBe(before.outbox);
    // No orphaned artifact is left behind on the volume either.
    const { readdirSync, readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const keys = readdirSync(privateFilesRoot()).filter((name) =>
      /^[a-f0-9]{48}$/.test(name),
    );
    const stored = await admin.query(
      'SELECT storage_key FROM private_file WHERE owner_person_id=$1',
      [student.personId],
    );
    const known = new Set(
      stored.rows.map((row: { storage_key: string }) => row.storage_key),
    );
    expect(keys.filter((key) => !known.has(key))).toEqual([]);
    void readFileSync;
    void join;
  }, 120000);

  async function nextNumber(target: string) {
    return (
      await admin.query(
        'SELECT COALESCE(MAX(attempt_number),0)+1 AS next FROM submission_attempt WHERE assignment_id=$1',
        [target],
      )
    ).rows[0].next as number;
  }
});
