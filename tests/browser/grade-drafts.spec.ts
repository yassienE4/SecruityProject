import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { seedAcademicTerm } from '../../apps/api/test/helpers/catalog';
import {
  seedAssignment,
  seedEnrollment,
  seedTeachingDuty,
} from '../../apps/api/test/helpers/assignments';
import { seedMembershipOffering } from '../../apps/api/test/helpers/membership';
import {
  seedPrivateFileGrant,
  syntheticPdf,
} from '../../apps/api/test/helpers/private-files';
import { resetAttemptLedger } from '../../apps/api/test/helpers/attempts';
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

test('an instructor drafts and signs off a mark while a teaching assistant may only draft and the graded student never sees it', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(420000);
  // Four genuinely isolated cookie jars: the graded student, the instructor who
  // signs off, a teaching assistant who may draft only, and a second student who
  // is enrolled but is never graded in this journey.
  const instructorContext = await browser.newContext({ baseURL: origin });
  const assistantContext = await browser.newContext({ baseURL: origin });
  const otherStudentContext = await browser.newContext({ baseURL: origin });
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
      [userId, personId, `grade-${userId}@example.invalid`],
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

  /** The student submits through the real form so the worker scans real bytes. */
  async function upload(page: Page, filename: string) {
    await page.getByLabel('PDF file').setInputFiles({
      name: filename,
      mimeType: 'application/pdf',
      buffer: syntheticPdf(filename),
    });
    await page.getByRole('button', { name: 'Upload and queue a scan' }).click();
  }

  /** Wait for the worker's real scan verdict to become visible. */
  async function settled(page: Page, title: string) {
    const article = page.getByRole('article', {
      name: `Assignment ${title}`,
      exact: true,
    });
    await expect(article).toBeVisible();
    await expect(article).toContainText(
      /Clean — usable when it is the latest timely clean attempt|Rejected by the scanner|Scan error/,
      { timeout: 240000 },
    );
    return article;
  }

  try {
    // The browser suite shares one database and one loopback address with the
    // activation throttle ledger, so clear it before creating actors.
    await resetAttemptLedger(pool);
    const student = await account(context, 'Synthetic Graded Student');
    const instructor = await account(
      instructorContext,
      'Synthetic Signing Instructor',
    );
    const assistant = await account(
      assistantContext,
      'Synthetic Drafting Assistant',
    );
    const otherStudent = await account(
      otherStudentContext,
      'Synthetic Ungraded Student',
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
      code: `T-GRADE-${short()}`,
      startsAt: new Date(Date.UTC(2027, 0, 5, 8, 0, 0)),
      endsAt: new Date(Date.UTC(2027, 5, 20, 18, 0, 0)),
      status: 'ACTIVE',
    });
    const { offeringId } = await seedMembershipOffering(pool, {
      departmentId: department,
      termId,
      courseCode: `GRD-${short()}`,
      status: 'OPEN',
    });

    const title = 'Synthetic graded report';
    const assignmentId = await seedAssignment(pool, {
      offeringId,
      createdBy: instructor.userId,
      title,
      dueAt: new Date(Date.UTC(2027, 0, 15, 23, 59, 0)),
      dueTimeZone: 'Europe/Berlin',
      maxScore: 100,
    });

    // Two live teaching duties with different reviewed actions: the instructor
    // holds `grade.publish` (sign-off), the assistant holds `grade.draft` only.
    // A student-side `grade.read` is granted so the denial below is about the
    // teaching duty and the draft rule, not about a missing grant.
    for (const [person, role, actions] of [
      [
        instructor,
        'instructor',
        ['grade.draft', 'grade.read', 'grade.publish'],
      ],
      [assistant, 'teaching_assistant', ['grade.draft', 'grade.read']],
    ] as const) {
      await seedTeachingDuty(pool, {
        userId: person.userId,
        personId: person.personId,
        offeringId,
        duty: role === 'instructor' ? 'INSTRUCTOR' : 'TEACHING_ASSISTANT',
        changedBy: instructor.userId,
      });
      for (const action of actions)
        await seedPrivateFileGrant(pool, {
          userId: person.userId,
          role,
          action,
          resourceKind: 'grade',
          offeringId,
          organizationId: university,
        });
    }
    // The grading surface also reads each student's eligible attempt, which is
    // the submission slice's own attempt kind.
    for (const person of [instructor, assistant])
      await seedPrivateFileGrant(pool, {
        userId: person.userId,
        role: person === instructor ? 'instructor' : 'teaching_assistant',
        action: 'marking.read',
        offeringId,
        organizationId: university,
      });

    for (const person of [student, otherStudent]) {
      await seedEnrollment(pool, {
        userId: person.userId,
        personId: person.personId,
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
          userId: person.userId,
          role: 'student',
          action,
          offeringId,
          organizationId: university,
        });
    }

    // The graded student submits through the real Next→Nest path and the worker's
    // real ClamAV verdict makes attempt 1 the selected one.
    await page.goto('/submissions');
    await upload(page, 'graded-attempt-one.pdf');
    await expect(
      page.getByText(/Attempt 1 received by the server and quarantined/),
    ).toBeVisible();
    const settledAttempt = await settled(page, title);
    await expect(settledAttempt).toContainText(
      'Selected for assessment: attempt 1.',
    );

    // Before any draft exists, the student's grading page is an explicitly empty
    // and un-manageable view: no marking surface, no draft.
    await page.goto('/grades');
    await expect(
      page.getByRole('heading', { name: 'Grade drafts and feedback' }),
    ).toBeVisible();
    await expect(
      page.getByText(/No delivery is gradable from your current authority/),
    ).toBeVisible();
    await expect(
      page.getByRole('list', { name: 'Gradable assignments' }),
    ).toHaveCount(0);

    // The instructor drafts a mark with deliberately hostile-looking feedback.
    const instructorPage = await instructorContext.newPage();
    await instructorPage.goto('/grades');
    const gradable = instructorPage.getByRole('list', {
      name: 'Gradable assignments',
    });
    await expect(gradable).toBeVisible();
    const article = gradable.getByRole('article', {
      name: `Mark ${title}`,
      exact: true,
    });
    await expect(article).toBeVisible();
    await expect(article).toContainText('Synthetic Graded Student');
    await expect(article).toContainText('Selected for assessment: attempt 1.');
    await expect(article).toContainText('Maximum score: 100');

    await article
      .getByRole('button', {
        name: 'Start a draft for Synthetic Graded Student',
      })
      .click();
    // Feedback that a marker could plausibly paste and that must be stored and
    // shown as characters. It survives the edge WAF, which is the point: the
    // application-layer inertness has to hold for content that is actually
    // stored.
    const feedbackText = '<b>bold</b></div><u>under</u> & "quoted" evidence';
    await article.getByLabel('Score (0 to 100)').fill('72');
    await article
      .getByLabel('Feedback (plain text, shown as written)')
      .fill(feedbackText);
    await article.getByRole('button', { name: 'Save draft' }).click();
    await expect(
      instructorPage.getByText(/Draft saved against the current eligibility/),
    ).toBeVisible();
    await expect(article).toContainText(
      'Bound to the current eligibility revision and maximum score.',
    );
    await expect(article).toContainText('Draft score: 72 of 100');

    // The feedback is literal text. It appears in the document as characters and
    // is never promoted to markup, so the pasted `<b>`/`<u>` never become elements.
    await expect(article.getByRole('blockquote')).toContainText(feedbackText);
    await expect(
      article.locator('blockquote b, blockquote u, blockquote script'),
    ).toHaveCount(0);

    // An *active* payload never reaches the route at all: since #24 the pinned edge
    // WAF refuses it before the application sees the body. Both properties are
    // proven, at the layer that owns them.
    const instructorRoster = await (
      await instructorContext.request.get(
        `/api/grades/assignments/${assignmentId}`,
      )
    ).json();
    const gradedRow = instructorRoster.students.find(
      (row: { displayName: string }) =>
        row.displayName === 'Synthetic Graded Student',
    );
    expect(
      (
        await post(instructorContext, '/api/grades/drafts', {
          assignmentId,
          enrollmentId: gradedRow.enrollmentId,
          attemptId: gradedRow.eligibleAttemptId,
          score: 10,
          feedback: '<img src=x onerror=alert(1)><script>alert(1)</script>',
          expectedEligibilityVersion: 0,
          expectedMaximumScore: 100,
        })
      ).status(),
    ).toBe(403);
    // ...and nothing was written for it.
    expect(
      (await pool.query('SELECT count(*)::int AS total FROM grade_draft'))
        .rows[0].total,
    ).toBe(1);

    // The instructor holds the reviewed sign-off action, so the button is live and
    // signing off records it over this exact content.
    const signOff = article.getByRole('button', {
      name: 'Sign off this draft',
    });
    await expect(signOff).toBeEnabled();
    await signOff.click();
    await expect(
      instructorPage.getByText(/Draft signed off over this exact content/),
    ).toBeVisible();
    await expect(article).toContainText(
      'You signed it off. Any later change to the mark, the feedback or the binding withdraws that sign-off.',
    );

    // Editing the mark is a content change, so the sign-off is withdrawn rather
    // than carried over to a mark it was not given for.
    await article.getByRole('button', { name: 'Edit draft' }).click();
    await article.getByLabel('Score (0 to 100)').fill('80');
    await article.getByRole('button', { name: 'Save draft' }).click();
    await expect(
      instructorPage.getByText(/Draft updated against the current revision/),
    ).toBeVisible();
    await expect(article).toContainText('Draft score: 80 of 100');
    await expect(article).toContainText('It has not been signed off.');
    await expect(article).toContainText(feedbackText);

    // The teaching assistant sees the same draft but has no sign-off: the reviewed
    // catalog gives them drafting and not publishing.
    const assistantPage = await assistantContext.newPage();
    await assistantPage.goto('/grades');
    const assistantArticle = assistantPage
      .getByRole('list', { name: 'Gradable assignments' })
      .getByRole('article', { name: `Mark ${title}`, exact: true });
    await expect(assistantArticle).toContainText('Draft score: 80 of 100');
    await expect(
      assistantArticle.getByRole('button', { name: 'Sign off this draft' }),
    ).toBeDisabled();
    await expect(assistantArticle).toContainText(
      'A teaching assistant may draft but never sign off.',
    );
    // ...and the refusal is Nest's, not a hidden button: the exact identifier is
    // refused over HTTP.
    const assistantMarking = await assistantContext.request.get(
      `/api/grades/assignments/${assignmentId}`,
    );
    expect(assistantMarking.status()).toBe(200);
    const assistantBody = await assistantMarking.json();
    const assistantDraft = assistantBody.students.find(
      (row: { draft: { id: string } | null }) => row.draft !== null,
    ).draft;
    expect(assistantDraft).toMatchObject({ score: 80, canConfirm: false });
    expect(
      (
        await post(
          assistantContext,
          `/api/grades/drafts/${assistantDraft.id}/confirm`,
          {
            expectedEligibilityVersion: 0,
            expectedMaximumScore: 100,
            expectedVersion: assistantDraft.version,
          },
        )
      ).status(),
    ).toBe(403);

    // A second eligible attempt advances the eligibility revision, which makes the
    // existing draft visibly stale and unpublishable until it is rechecked.
    await page.goto('/submissions');
    await upload(page, 'graded-attempt-two.pdf');
    await expect(
      page.getByText(/Attempt 2 received by the server and quarantined/),
    ).toBeVisible();
    const secondSettled = await settled(page, title);
    await expect(secondSettled).toContainText(
      'Selected for assessment: attempt 2.',
      { timeout: 240000 },
    );

    await instructorPage.reload();
    const staleArticle = instructorPage
      .getByRole('list', { name: 'Gradable assignments' })
      .getByRole('article', { name: `Mark ${title}`, exact: true });
    await expect(staleArticle).toContainText(
      'The eligibility revision changed after this draft was saved, so the attempt selection must be rechecked.',
    );
    await expect(
      staleArticle.getByRole('button', { name: 'Sign off this draft' }),
    ).toBeDisabled();

    // Revalidating names the newly selected attempt explicitly; the draft is then
    // fresh again and can be signed off.
    await staleArticle.getByRole('button', { name: 'Edit draft' }).click();
    await staleArticle.getByLabel('Score (0 to 100)').fill('80');
    await staleArticle.getByRole('button', { name: 'Save draft' }).click();
    await expect(
      instructorPage.getByText(/Draft updated against the current revision/),
    ).toBeVisible();
    const revalidated = instructorPage
      .getByRole('list', { name: 'Gradable assignments' })
      .getByRole('article', { name: `Mark ${title}`, exact: true });
    await expect(revalidated).toContainText(
      'Bound to the current eligibility revision and maximum score.',
    );
    await expect(
      revalidated.getByRole('button', { name: 'Sign off this draft' }),
    ).toBeEnabled();

    // The ungraded student has no attempt at all, so the marking surface lists no
    // row for them: the roster is derived from real submissions, and a person with
    // nothing to mark never gets an empty assessment form to submit into.
    await assistantPage.reload();
    const assistantUngraded = assistantPage
      .getByRole('list', { name: 'Gradable assignments' })
      .getByRole('article', { name: `Mark ${title}`, exact: true });
    const assistantStudents = assistantUngraded.getByRole('list', {
      name: `Students on ${title}`,
    });
    await expect(assistantStudents).toContainText('Synthetic Graded Student');
    await expect(assistantStudents).not.toContainText(
      'Synthetic Ungraded Student',
    );
    // The server roster says the same thing: only a person with a real attempt is
    // a row, so there is no empty row to draft into.
    const roster = await (
      await assistantContext.request.get(
        `/api/grades/assignments/${assignmentId}`,
      )
    ).json();
    expect(
      roster.students.map((row: { displayName: string }) => row.displayName),
    ).toEqual(['Synthetic Graded Student']);
    await expect(
      assistantPage.getByRole('button', {
        name: /^Start a draft for /,
      }),
    ).toHaveCount(0);

    // The graded student still sees nothing: no draft, no marking surface, and no
    // draft identifier anywhere in the grading payload.
    await page.goto('/grades');
    await expect(
      page.getByText(/No delivery is gradable from your current authority/),
    ).toBeVisible();
    const studentMarking = await context.request.get('/api/grades/assignments');
    expect(studentMarking.status()).toBe(200);
    const studentBody = await studentMarking.json();
    expect(studentBody).toMatchObject({ manageable: false, items: [] });
    expect(JSON.stringify(studentBody)).not.toContain(assistantDraft.id);
    // The student's own submissions view never mentions a mark.
    await page.goto('/submissions');
    await expect(page.getByText(/Draft score/)).toHaveCount(0);
  } finally {
    await pool.end();
    await instructorContext.close();
    await assistantContext.close();
    await otherStudentContext.close();
  }
});
