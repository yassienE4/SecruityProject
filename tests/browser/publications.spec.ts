import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext } from '@playwright/test';
import { seedAcademicTerm } from '../../apps/api/test/helpers/catalog';
import {
  seedAssignment,
  seedEnrollment,
  seedTeachingDuty,
} from '../../apps/api/test/helpers/assignments';
import { seedMembershipOffering } from '../../apps/api/test/helpers/membership';
import { seedPrivateFileGrant } from '../../apps/api/test/helpers/private-files';
import { resetAttemptLedger } from '../../apps/api/test/helpers/attempts';
import {
  seedAttempt,
  seedReceipt,
} from '../../apps/api/test/helpers/submissions';
import { resetPublications } from '../../apps/api/test/helpers/publications';
import { previousTotpStep } from './totp-step';

const apiRequire = createRequire(resolve('apps/api/package.json'));
const { Pool } = apiRequire('pg');
const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';

/** Minimal RFC 6238 code so this journey owns its own authenticator. */
function authenticatorCode(secret: string) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret]
    .map((character) =>
      alphabet.indexOf(character).toString(2).padStart(5, '0'),
    )
    .join('');
  const bytes = Buffer.from(
    (bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)),
  );
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(previousTotpStep()));
  const digest = createHmac('sha1', bytes).update(counter).digest();
  const offset = digest[digest.length - 1]! & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(
    6,
    '0',
  );
}

function short() {
  return randomUUID().slice(0, 8).toUpperCase();
}

test('an instructor releases one confirmed result and only that student reads it, while everybody else sees nothing', async ({
  browser,
}) => {
  test.setTimeout(420000);
  // Two genuinely isolated cookie jars: the instructor who releases the result and
  // the enrolled student who receives it. A third, also-enrolled student shares
  // the same assignment and must never see the released value.
  const instructorContext = await browser.newContext({ baseURL: origin });
  const studentContext = await browser.newContext({ baseURL: origin });
  const otherStudentContext = await browser.newContext({ baseURL: origin });
  // SRS M03-03: a separate head-of-department approver with their own cookie jar.
  const approverContext = await browser.newContext({ baseURL: origin });
  const pool = new Pool({
    connectionString: process.env.MIGRATION_DATABASE_URL,
  });

  async function post(actor: BrowserContext, path: string, data: object) {
    const csrf = await actor.request.get('/api/auth/csrf');
    return actor.request.post(path, {
      headers: { origin, 'x-csrf-token': (await csrf.json()).csrfToken },
      data,
    });
  }

  /** A synthetic account activated through the real invitation and MFA routes. */
  async function account(actor: BrowserContext, name: string) {
    const userId = randomUUID();
    const personId = randomUUID();
    const token = randomBytes(32).toString('base64url');
    await pool.query('INSERT INTO person (id,display_name) VALUES ($1,$2)', [
      personId,
      name,
    ]);
    await pool.query(
      "INSERT INTO user_account (id,person_id,email_canonical,status) VALUES ($1,$2,$3,'INVITED')",
      [userId, personId, `publication-${userId}@example.invalid`],
    );
    // The suite activates every actor from one address; give each a fresh budget.
    await pool.query('DELETE FROM identity_attempt');
    await pool.query(
      "INSERT INTO action_token(id,user_id,purpose,token_hash,expires_at) VALUES ($1,$2,'INVITATION',$3,clock_timestamp()+interval '10 minutes')",
      [randomUUID(), userId, createHash('sha256').update(token).digest('hex')],
    );
    expect(
      (await post(actor, '/api/activation', { token, password })).status(),
    ).toBe(201);
    const enrollment = await post(actor, '/api/auth/enrollment', {});
    expect(enrollment.status()).toBe(201);
    expect(
      (
        await post(actor, '/api/auth/factor', {
          code: authenticatorCode((await enrollment.json()).secret),
          method: 'totp',
        })
      ).status(),
    ).toBe(201);
    return { userId, personId };
  }

  try {
    // The browser suite shares one database and one loopback address with the
    // activation throttle ledger, so clear it before creating actors. Published
    // revisions are undeletable rows, so the disposable history is cleared the
    // same way every other suite resets it.
    await resetAttemptLedger(pool);
    await resetPublications(pool);
    const instructor = await account(
      instructorContext,
      'Synthetic Releasing Instructor',
    );
    const student = await account(
      studentContext,
      'Synthetic Published Student',
    );
    const otherStudent = await account(
      otherStudentContext,
      'Synthetic Unreleased Student',
    );
    const approver = await account(
      approverContext,
      'Synthetic Head of Department',
    );

    const existing = await pool.query(
      "SELECT id FROM org_unit WHERE kind='UNIVERSITY'",
    );
    const university = existing.rows[0]?.id as string | undefined;
    if (!university) throw new Error('A seeded university is required');
    const faculty = (
      await pool.query(
        "SELECT id FROM org_unit WHERE kind='FACULTY' AND parent_id=$1 LIMIT 1",
        [university],
      )
    ).rows[0]?.id as string;
    const department = (
      await pool.query(
        "SELECT id FROM org_unit WHERE kind='DEPARTMENT' AND parent_id=$1 LIMIT 1",
        [faculty],
      )
    ).rows[0]?.id as string;
    const termId = await seedAcademicTerm(pool, {
      code: `T-PUB-${short()}`,
      startsAt: new Date(Date.UTC(2026, 8, 5, 8, 0, 0)),
      endsAt: new Date(Date.UTC(2027, 5, 20, 18, 0, 0)),
      status: 'ACTIVE',
    });
    const { offeringId } = await seedMembershipOffering(pool, {
      departmentId: department,
      termId,
      courseCode: `PUB-${short()}`,
      status: 'OPEN',
    });

    // The deadline has genuinely passed, which is a precondition for releasing a
    // result at all: a mark cannot be published while the student may still
    // submit legitimately.
    const title = 'Synthetic published report';
    const assignmentId = await seedAssignment(pool, {
      offeringId,
      createdBy: instructor.userId,
      title,
      dueAt: new Date(Date.now() - 86_400_000),
      dueTimeZone: 'Europe/Berlin',
      maxScore: 100,
    });

    await seedTeachingDuty(pool, {
      userId: instructor.userId,
      personId: instructor.personId,
      offeringId,
      duty: 'INSTRUCTOR',
      changedBy: instructor.userId,
    });
    for (const action of ['grade.draft', 'grade.read', 'grade.publish'])
      await seedPrivateFileGrant(pool, {
        userId: instructor.userId,
        role: 'instructor',
        action,
        resourceKind: 'grade',
        offeringId,
        organizationId: university,
      });
    await seedPrivateFileGrant(pool, {
      userId: instructor.userId,
      role: 'instructor',
      action: 'marking.read',
      offeringId,
      organizationId: university,
    });
    // The approver's authority is a delegated department scope, not a duty.
    await seedPrivateFileGrant(pool, {
      userId: approver.userId,
      role: 'academic_manager',
      action: 'grade.approve',
      resourceKind: 'grade',
      scope: 'ORG_UNIT',
      offeringId,
      organizationId: department,
    });

    // Both students are enrolled with their own synthetic clean attempt. The
    // attempt rows are seeded at the database seam because the interesting part
    // of this journey is publication, and the scan lifecycle is proven end to end
    // by the submission and grade-draft journeys; a CLEAN receipt is the shape
    // those journeys produce.
    const students = [
      { actor: student, displayName: 'Synthetic Published Student' },
      { actor: otherStudent, displayName: 'Synthetic Unreleased Student' },
    ];
    for (const entry of students) {
      const enrollmentId = await seedEnrollment(pool, {
        userId: entry.actor.userId,
        personId: entry.actor.personId,
        offeringId,
        changedBy: instructor.userId,
      });
      for (const action of [
        'attempt.upload',
        'attempt.read',
        'assignment.read',
        'grade.read',
      ])
        await seedPrivateFileGrant(pool, {
          userId: entry.actor.userId,
          role: 'student',
          action,
          resourceKind: action === 'grade.read' ? 'grade' : 'attempt',
          offeringId,
          organizationId: university,
        });
      const file = await seedReceipt(pool, {
        offeringId,
        ownerPersonId: entry.actor.personId,
        state: 'CLEAN',
        receivedAt: new Date(Date.now() - 172_800_000),
      });
      await seedAttempt(pool, {
        assignmentId,
        enrollmentId,
        offeringId,
        personId: entry.actor.personId,
        privateFileId: file,
        createdBy: entry.actor.userId,
      });
    }

    // Before anything is released, the student's results page is an explicitly
    // empty state. No draft, no placeholder and no borrowed value.
    const studentPage = await studentContext.newPage();
    await studentPage.goto('/results');
    await expect(
      studentPage.getByRole('heading', { name: 'Your published results' }),
    ).toBeVisible();
    await expect(
      studentPage.getByRole('list', { name: 'Your results' }),
    ).toBeVisible();
    await expect(
      studentPage.getByText(/No result has been released for you/),
    ).toBeVisible();
    await expect(studentPage.getByText(/Published result:/)).toHaveCount(0);

    // The instructor drafts and signs the mark off on the real grading surface.
    const instructorPage = await instructorContext.newPage();
    await instructorPage.goto('/grades');
    const article = instructorPage
      .getByRole('list', { name: 'Gradable assignments' })
      .getByRole('article', { name: `Mark ${title}`, exact: true });
    await expect(article).toBeVisible();
    await expect(article).toContainText('Synthetic Published Student');
    const studentRow = article.getByRole('list', {
      name: `Students on ${title}`,
    });
    const publishedRow = studentRow
      .locator('li', { hasText: 'Synthetic Published Student' })
      .first();
    await publishedRow
      .getByRole('button', {
        name: 'Start a draft for Synthetic Published Student',
      })
      .click();
    await publishedRow.getByLabel('Score (0 to 100)').fill('72');
    await publishedRow
      .getByLabel('Feedback (plain text, shown as written)')
      .fill('Clear method; the discussion of limitations is thin.');
    await publishedRow.getByRole('button', { name: 'Save draft' }).click();
    await expect(
      instructorPage.getByText(/Draft saved against the current eligibility/),
    ).toBeVisible();
    await publishedRow
      .getByRole('button', { name: 'Sign off this draft' })
      .click();
    await expect(
      instructorPage.getByText(/Draft signed off over this exact content/),
    ).toBeVisible();

    // SRS M03-03: a signed-off mark still cannot be released until a different
    // person, the head of department, approves it on their own queue.
    const approverPage = await approverContext.newPage();
    await approverPage.goto('/approvals');
    const pendingApproval = approverPage
      .getByRole('list', { name: 'Grade approvals' })
      .getByRole('article', {
        name: 'Approval for Synthetic Published Student',
      });
    await expect(pendingApproval).toContainText('72 / 100');
    await expect(pendingApproval).toContainText(
      'Synthetic Releasing Instructor',
    );
    await pendingApproval
      .getByRole('button', { name: /Approve this exact mark/ })
      .click();
    await expect(
      approverPage.getByText(/Approved\. The instructor may now publish/),
    ).toBeVisible();
    await instructorPage.reload();

    // Publishing is offered only once the server says it is legitimate. The
    // button is enabled here because the deadline passed, the draft is signed
    // off and approved, and no timely scan is outstanding.
    const publication = publishedRow.getByRole('region', {
      name: 'Publication for Synthetic Published Student',
    });
    const release = publication.getByRole('button', {
      name: 'Publish this result to Synthetic Published Student',
    });
    await expect(release).toBeEnabled();
    // A pre-hydration submit can never put the expectations in a URL: the form
    // posts, and its controls are disabled until React attaches.
    expect(
      await publication
        .locator('form')
        .evaluate((form) => (form.getAttribute('method') ?? '').toUpperCase()),
    ).toBe('POST');
    await release.click();
    await expect(
      instructorPage.getByText(/Result released to that one student/),
    ).toBeVisible();
    // The other student's row is a second, independent container: the assignment
    // is now marked published and its denominator frozen, but that student has no
    // result, so their grading stays open (#44, F11).
    await expect(article).toContainText(
      'Grading stays open for students who have no published result yet.',
    );
    const otherRow = studentRow
      .locator('li', { hasText: 'Synthetic Unreleased Student' })
      .first();
    await expect(
      otherRow.getByRole('button', {
        name: 'Start a draft for Synthetic Unreleased Student',
      }),
    ).toBeEnabled();

    // The graded student now reads exactly their own released value, with the
    // frozen denominator and the plain-text feedback.
    await studentPage.goto('/results');
    const released = studentPage
      .getByRole('list', { name: 'Your results' })
      .getByRole('article', { name: `Result for ${title}`, exact: true });
    await expect(released).toBeVisible();
    await expect(released).toContainText('Published result: 72 of 100');
    await expect(released).toContainText('revision 1');
    await expect(released.getByRole('blockquote')).toContainText(
      'Clear method; the discussion of limitations is thin.',
    );

    // The second student is enrolled in the same delivery and sees no result: one
    // student's release does not release a classmate's.
    const otherPage = await otherStudentContext.newPage();
    await otherPage.goto('/results');
    const otherArticle = otherPage
      .getByRole('list', { name: 'Your results' })
      .getByRole('article', { name: `Result for ${title}`, exact: true });
    await expect(otherArticle).toContainText(
      'A result has been published for this assignment, but this is not your own released value',
    );
    await expect(otherPage.getByText(/Published result:/)).toHaveCount(0);

    // SRS M04-02: the student's signed transcript verifies on the public page
    // for someone with no account, and an edited copy does not.
    const pdf = await (
      await studentContext.request.get('/api/grades/transcript?format=pdf')
    ).body();
    expect(pdf.toString('latin1')).toMatch(/Verification ID: [0-9a-f-]{36}/);
    const verifierContext = await browser.newContext();
    try {
      const verifier = await verifierContext.newPage();
      await verifier.goto('/verify');
      await verifier.getByLabel('Transcript PDF').setInputFiles({
        name: 'transcript.pdf',
        mimeType: 'application/pdf',
        buffer: pdf,
      });
      await expect(verifier.getByText(/^Verified\./)).toBeVisible();
      await expect(verifier.getByText('Ed25519, key version 1')).toBeVisible();
      const edited = Buffer.from(pdf);
      edited.writeUInt8(edited.readUInt8(200) ^ 1, 200);
      await verifier.getByLabel('Transcript PDF').setInputFiles({
        name: 'edited.pdf',
        mimeType: 'application/pdf',
        buffer: edited,
      });
      await expect(verifier.getByText(/^Not verified\./)).toBeVisible();
    } finally {
      await verifierContext.close();
    }

    // The HTTP answer agrees with the rendered one, at the student's own scope.
    const own = await (
      await studentContext.request.get('/api/grades/results')
    ).json();
    expect(own.items).toHaveLength(1);
    expect(own.items[0]).toMatchObject({
      assignmentId,
      resultsPublished: true,
      result: { score: 72, maximumScore: 100, revision: 1 },
    });
    const theirs = await (
      await otherStudentContext.request.get('/api/grades/results')
    ).json();
    expect(theirs.items[0]).toMatchObject({
      assignmentId,
      resultsPublished: true,
      result: null,
    });
    // A guessed identifier is not an existence oracle: it returns only rows the
    // caller may read, and that student's own container is the only one.
    const guessed = await otherStudentContext.request.get(
      `/api/grades/results?assignmentId=${assignmentId}`,
    );
    expect(guessed.status()).toBe(200);
    const guessedBody = (await guessed.json()) as {
      items: { assignmentId: string; result: unknown }[];
    };
    expect(guessedBody.items).toHaveLength(1);
    expect(guessedBody.items[0]).toMatchObject({
      assignmentId,
      result: null,
    });
    const absent = await otherStudentContext.request.get(
      `/api/grades/results?assignmentId=${randomUUID()}`,
    );
    expect(absent.status()).toBe(200);
    expect(((await absent.json()) as { items: unknown[] }).items).toEqual([]);

    // Releasing one result publishes nobody else's.
    expect(
      (await pool.query('SELECT count(*)::int AS total FROM grade_publication'))
        .rows[0].total,
    ).toBe(1);
    // The released container is closed; a classmate's is not, so their mark can
    // still be authored (#44, F11).
    const roster = await (
      await instructorContext.request.get(
        `/api/grades/assignments/${assignmentId}`,
      )
    ).json();
    const unreleased = roster.students.find(
      (row: { displayName: string }) =>
        row.displayName === 'Synthetic Unreleased Student',
    );
    expect(
      (
        await post(instructorContext, '/api/grades/drafts', {
          assignmentId,
          enrollmentId: unreleased.enrollmentId,
          attemptId: unreleased.eligibleAttemptId,
          score: 90,
          feedback: 'A late second opinion.',
          expectedEligibilityVersion: roster.eligibilityVersion,
          expectedMaximumScore: roster.maxScore,
        })
      ).status(),
    ).toBe(201);
    // ...and the released value is still exactly the one the student read.
    expect(
      (await pool.query('SELECT score FROM grade_publication')).rows[0].score,
    ).toBe(72);
  } finally {
    await pool.end();
    await instructorContext.close();
    await studentContext.close();
    await otherStudentContext.close();
  }
});
