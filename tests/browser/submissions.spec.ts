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

test('a student submits a PDF through the real Next to Nest path while an instructor inspects the settled attempt and an unrelated context sees nothing', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(300000);
  // Three genuinely isolated cookie jars: the submitting student, the marking
  // instructor and a second student who is enrolled but has not submitted.
  const instructorContext = await browser.newContext({ baseURL: origin });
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
      [userId, personId, `submission-${userId}@example.invalid`],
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

  /**
   * The upload route is multipart, so the browser form is the honest client: it
   * carries the session cookie, the CSRF token and a real file part in one body.
   */
  async function uploadThrough(page: Page, filename: string, bytes: Buffer) {
    await page.getByLabel('PDF file').setInputFiles({
      name: filename,
      mimeType: 'application/pdf',
      buffer: bytes,
    });
    await page.getByRole('button', { name: 'Upload and queue a scan' }).click();
  }

  /** Wait for the worker's real scan to settle the attempt's visible state. */
  async function settled(page: Page, title: string) {
    const article = page.getByRole('article', {
      name: `Assignment ${title}`,
      exact: true,
    });
    await expect(article).toBeVisible();
    await expect(article).toContainText(
      /Clean, counts if it is your latest clean on-time attempt|Rejected by the scanner|Scan error/,
      { timeout: 180000 },
    );
    return article;
  }

  try {
    // The browser suite shares one database and one loopback address with the
    // activation throttle ledger, so clear it before creating actors.
    await resetAttemptLedger(pool);
    const student = await account(context, 'Synthetic Submitting Student');
    const instructor = await account(
      instructorContext,
      'Synthetic Marking Instructor',
    );
    const otherStudent = await account(
      otherStudentContext,
      'Synthetic Enrolled Non-Submitter',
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
      code: `T-SUBMIT-${short()}`,
      startsAt: new Date(Date.UTC(2027, 0, 5, 8, 0, 0)),
      endsAt: new Date(Date.UTC(2027, 5, 20, 18, 0, 0)),
      status: 'ACTIVE',
    });
    const { offeringId } = await seedMembershipOffering(pool, {
      departmentId: department,
      termId,
      courseCode: `CRS-${short()}`,
      status: 'OPEN',
    });

    // A deadline in the future keeps the upload unambiguously timely, so this
    // journey exercises selection rather than late handling (which the
    // integration suite owns, since only a server-side receipt can express it).
    const assignmentId = await seedAssignment(pool, {
      offeringId,
      createdBy: instructor.userId,
      title: 'Synthetic assessed report',
      dueAt: new Date(Date.UTC(2027, 0, 15, 23, 59, 0)),
      dueTimeZone: 'Europe/Berlin',
      maxScore: 100,
    });

    // The instructor holds a live teaching duty plus the exact marking grant on
    // the attempt kind; the students hold a live enrollment plus the exact
    // student-side grants. Neither fact is inferred from the other.
    await seedTeachingDuty(pool, {
      userId: instructor.userId,
      personId: instructor.personId,
      offeringId,
      changedBy: instructor.userId,
    });
    for (const action of ['marking.read', 'submission.download'])
      await seedPrivateFileGrant(pool, {
        userId: instructor.userId,
        role: 'instructor',
        action,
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
        'submission.download',
        'assignment.read',
      ])
        await seedPrivateFileGrant(pool, {
          userId: person.userId,
          role: 'student',
          action,
          offeringId,
          organizationId: university,
        });
    }

    await page.goto('/submissions');
    await expect(
      page.getByRole('heading', {
        name: 'Submission attempts and eligibility',
        exact: true,
      }),
    ).toBeVisible();
    const mineList = page.getByRole('list', {
      name: 'My assignments and attempts',
    });
    await expect(mineList).toBeVisible();
    const article = mineList.getByRole('article', {
      name: 'Assignment Synthetic assessed report',
      exact: true,
    });
    await expect(article).toBeVisible();

    // The deadline is stated as an explicit instant in a named zone, never as an
    // implicit server or browser local time.
    await expect(article).toContainText('Effective deadline:');
    await expect(article).toContainText('Europe/Berlin');
    await expect(article).toContainText(
      "Only the server's receipt time of a completed upload decides timeliness.",
    );
    await expect(article).toContainText('No attempt received yet.');
    await expect(article).toContainText(
      'No timely clean attempt is selected yet.',
    );

    // A clean upload is accepted as a *pending* attempt: the UI must not imply it
    // is usable or downloadable before the real scan decides.
    const filename = 'browser-submission-attempt.pdf';
    const bytes = syntheticPdf('browser submission journey');
    await uploadThrough(page, filename, bytes);
    await expect(
      page.getByText(/Attempt 1 received by the server and quarantined/),
    ).toBeVisible();
    await expect(
      page.getByText(
        /nobody can mark or download it until the scan finds it clean/,
      ),
    ).toBeVisible();

    const settledArticle = await settled(page, 'Synthetic assessed report');
    await expect(settledArticle).toContainText(
      'Clean, counts if it is your latest clean on-time attempt',
    );
    await expect(settledArticle).toContainText(
      'Selected for assessment: attempt 1.',
    );
    await expect(settledArticle).toContainText(
      'Received by the server on or before your effective deadline.',
    );
    await expect(settledArticle).toContainText(filename);

    // The download link appears only for a clean, selected attempt and points at
    // the separately authorized private-file route.
    const download = settledArticle.getByRole('link', {
      name: 'Download attempt 1',
    });
    await expect(download).toHaveAttribute(
      'href',
      /\/api\/private-files\/[0-9a-f-]{36}\/download$/,
    );
    const fileId = (await download.getAttribute('href'))!.split('/')[3]!;
    const fetched = await context.request.get(
      `/api/private-files/${fileId}/download`,
    );
    expect(fetched.status()).toBe(200);
    expect(fetched.headers()['content-type']).toBe('application/pdf');
    expect(fetched.headers()['x-content-type-options']).toBe('nosniff');
    expect(Buffer.compare(Buffer.from(await fetched.body()), bytes)).toBe(0);

    // The instructor's own context, through the real marking view, sees the
    // settled attempt and the deterministic selection for that student.
    const instructorPage: Page = await instructorContext.newPage();
    await instructorPage.goto('/submissions');
    await expect(
      instructorPage.getByRole('heading', {
        name: 'Attempts you may inspect',
        exact: true,
      }),
    ).toBeVisible();
    const inspected = instructorPage.getByRole('article', {
      name: 'Inspect Synthetic assessed report',
      exact: true,
    });
    await expect(inspected).toBeVisible();
    await expect(inspected).toContainText('Synthetic Submitting Student');
    await expect(inspected).toContainText(
      'Selected for assessment: attempt 1.',
    );
    await expect(inspected).toContainText(
      'No timely attempt is still scanning, so publication is not held by a pending scan.',
    );
    // The inspection view names the settled attempt and offers the bytes only
    // through the separate private-file route. The link itself grants nothing:
    // Nest re-decides the clean-file authority on the download request, so the
    // same URL is refused for an actor without the grant.
    const inspectedDownload = inspected.getByRole('link', {
      name: 'Download attempt 1',
    });
    await expect(inspectedDownload).toHaveAttribute(
      'href',
      `/api/private-files/${fileId}/download`,
    );
    const inspectedBytes = await instructorContext.request.get(
      `/api/private-files/${fileId}/download`,
    );
    expect(inspectedBytes.status()).toBe(200);
    expect(
      Buffer.compare(Buffer.from(await inspectedBytes.body()), bytes),
    ).toBe(0);
    // A staff account holds no student enrollment. Nest still answers the student
    // read, so the page renders that section — with no assignment article and no
    // attempt in it — rather than pretending the actor has a student view.
    await expect(
      instructorPage
        .getByRole('list', { name: 'My assignments and attempts' })
        .getByRole('article'),
    ).toHaveCount(0);

    // The second student is in the same delivery and still sees nothing of the
    // first student's attempt: history is per person, not per offering.
    const otherPage: Page = await otherStudentContext.newPage();
    await otherPage.goto('/submissions');
    await expect(
      otherPage
        .getByRole('list', { name: 'My assignments and attempts' })
        .getByRole('article', {
          name: 'Assignment Synthetic assessed report',
          exact: true,
        }),
    ).toContainText('No attempt received yet.');
    await expect(otherPage.getByText(filename)).toHaveCount(0);
    await expect(otherPage.getByRole('link', { name: /Download/ })).toHaveCount(
      0,
    );
    // The identifier is not the authorization: the same clean file URL is
    // refused for a student who holds no relationship to that receipt's owner.
    expect(
      (
        await otherStudentContext.request.get(
          `/api/private-files/${fileId}/download`,
        )
      ).status(),
    ).toBe(403);

    // Cross-context denial is decided by Nest, not hidden by the page: the other
    // student's own history for this assignment is empty, and the identifier is
    // refused for the instructor acting as a student.
    const otherHistory = await otherStudentContext.request.get(
      '/api/submissions?limit=50',
    );
    expect(otherHistory.status()).toBe(200);
    const otherBody = await otherHistory.json();
    const otherRow = otherBody.items.find(
      (row: { id: string }) => row.id === assignmentId,
    );
    expect(otherRow).toMatchObject({ attempts: [], eligibleAttemptId: null });

    // The instructor has marking authority but no enrollment, so their student
    // history is the ordinary empty view rather than this attempt.
    const instructorHistory = await instructorContext.request.get(
      '/api/submissions?limit=50',
    );
    expect(instructorHistory.status()).toBe(200);
    expect((await instructorHistory.json()).items).toEqual([]);
    // ...and the marking listing is an explicitly empty, un-manageable view for a
    // student rather than an error, while the student read is a uniform empty
    // view for the second student rather than a denial oracle.
    const studentMarking = await otherStudentContext.request.get(
      '/api/submissions/marking',
    );
    expect(studentMarking.status()).toBe(200);
    expect(await studentMarking.json()).toMatchObject({
      manageable: false,
      items: [],
    });
    expect(
      (await context.request.get(`/api/submissions/${assignmentId}`)).status(),
    ).toBe(200);
    const otherDetail = await otherStudentContext.request.get(
      `/api/submissions/${assignmentId}`,
    );
    expect(otherDetail.status()).toBe(200);
    expect(await otherDetail.json()).toMatchObject({ attempts: [] });
  } finally {
    await pool.end();
    await instructorContext.close();
    await otherStudentContext.close();
  }
});
