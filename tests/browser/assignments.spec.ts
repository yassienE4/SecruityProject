import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { seedAcademicTerm } from '../../apps/api/test/helpers/catalog';
import {
  seedAssignmentAuthority,
  seedEnrollment,
  seedTeachingDuty,
} from '../../apps/api/test/helpers/assignments';
import { seedMembershipOffering } from '../../apps/api/test/helpers/membership';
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

test.describe.configure({ mode: 'serial' });

test('an instructor sets a deadline and one student-specific extension through the real Next to Nest path while a second student context stays unaffected', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(240000);
  const student = await browser.newContext({ baseURL: origin });
  const otherStudent = await browser.newContext({ baseURL: origin });
  const pool = new Pool({
    connectionString: process.env.MIGRATION_DATABASE_URL,
  });
  try {
    async function post(actor: BrowserContext, path: string, data: object) {
      const csrf = await actor.request.get('/api/auth/csrf');
      return actor.request.post(path, {
        headers: { origin, 'x-csrf-token': (await csrf.json()).csrfToken },
        data,
      });
    }
    async function activate(actor: BrowserContext, token: string) {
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
    }
    /** A synthetic account with a real activation token, returned unactivated. */
    async function account(actor: BrowserContext, name: string) {
      const userId = randomUUID();
      const personId = randomUUID();
      const token = randomBytes(32).toString('base64url');
      const email = `assignment-${userId}@example.invalid`;
      await pool.query('INSERT INTO person (id,display_name) VALUES ($1,$2)', [
        personId,
        name,
      ]);
      await pool.query(
        "INSERT INTO user_account (id,person_id,email_canonical,status) VALUES ($1,$2,$3,'INVITED')",
        [userId, personId, email],
      );
      // The suite activates every actor from one address; give each a fresh budget.
      await pool.query('DELETE FROM identity_attempt');
      await pool.query(
        "INSERT INTO action_token(id,user_id,purpose,token_hash,expires_at) VALUES ($1,$2,'INVITATION',$3,clock_timestamp()+interval '10 minutes')",
        [
          randomUUID(),
          userId,
          createHash('sha256').update(token).digest('hex'),
        ],
      );
      await activate(actor, token);
      return { userId, personId, email };
    }

    // Fixture accounts are created through the real activation endpoint, which is
    // throttled per source address. Every browser journey's actors share the
    // loopback address, so this journey clears that one bucket around its own
    // fixture work; the throttle itself is covered by the integration suite and
    // is not what this journey is testing.
    await pool.query('DELETE FROM identity_attempt');
    const instructor = await account(
      context,
      'Synthetic Assignment Instructor',
    );
    const enrolled = await account(student, 'Synthetic Assignment Student');
    const unaffected = await account(
      otherStudent,
      'Synthetic Unaffected Student',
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
      code: `T-ASSIGN-${short()}`,
      startsAt: new Date(Date.UTC(2027, 0, 5, 8, 0, 0)),
      endsAt: new Date(Date.UTC(2027, 5, 20, 18, 0, 0)),
      status: 'ACTIVE',
    });
    const courseCode = `CRS-${short()}`;
    const { offeringId } = await seedMembershipOffering(pool, {
      departmentId: department,
      termId,
      courseCode,
      status: 'OPEN',
    });

    await seedTeachingDuty(pool, {
      userId: instructor.userId,
      personId: instructor.personId,
      offeringId,
      changedBy: instructor.userId,
    });
    await seedAssignmentAuthority(pool, {
      userId: instructor.userId,
      role: 'instructor',
      scopeType: 'OFFERING',
      scopeId: offeringId,
    });
    for (const person of [enrolled, unaffected]) {
      await seedEnrollment(pool, {
        userId: person.userId,
        personId: person.personId,
        offeringId,
        changedBy: instructor.userId,
      });
      await seedAssignmentAuthority(pool, {
        userId: person.userId,
        role: 'student',
        scopeType: 'OFFERING',
        scopeId: offeringId,
        actions: ['assignment.read', 'extension.read'],
      });
    }

    await page.goto('/assignments');
    await expect(
      page.getByRole('heading', {
        name: 'Assignments and individual extensions',
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Assignments you may manage' }),
    ).toBeVisible();
    // Only the delivery the instructor actually teaches is offered.
    await expect(page.getByLabel('Filter by offering')).toHaveValue('');
    const offeringOptions = page
      .getByLabel('Filter by offering')
      .locator('option')
      .filter({ hasText: courseCode });
    await expect(offeringOptions).toHaveCount(1);

    // A deadline is entered as a wall clock in an explicit zone, never as an
    // implicit server or browser zone.
    const createForm = page.getByRole('group', {
      name: 'Create an assignment',
      exact: true,
    });
    await createForm
      .getByLabel('Title', { exact: true })
      .fill('Synthetic essay 1');
    await createForm
      .getByLabel('Instructions (plain text)')
      .fill('Answer both questions in plain text.');
    await createForm
      .getByLabel('Deadline, wall clock in the zone below')
      .fill('2027-06-30T23:59');
    await createForm
      .getByLabel('IANA time zone for display')
      .fill('Europe/Berlin');
    await createForm.getByLabel('Maximum score').fill('100');
    await createForm.getByRole('button', { name: 'Create assignment' }).click();
    await expect(
      page.getByText('Assignment created with its audit record'),
    ).toBeVisible();

    const created = await (
      await context.request.get('/api/assignments/managed')
    ).json();
    const assignment = created.items.find(
      (row: { title: string }) => row.title === 'Synthetic essay 1',
    );
    expect(assignment).toMatchObject({
      offeringId,
      maxScore: 100,
      dueTimeZone: 'Europe/Berlin',
      resultsPublished: false,
      eligibilityVersion: 0,
    });
    // 23:59 in Berlin summer time is 21:59 UTC, stored as an exact instant.
    expect(assignment.dueAt).toBe('2027-06-30T21:59:00.000Z');
    await expect(
      page.getByRole('list', { name: 'Managed assignments' }),
    ).toContainText('23:59');
    await expect(
      page.getByRole('list', { name: 'Managed assignments' }),
    ).toContainText('Europe/Berlin');

    // The enrolled student sees exactly this assignment and their own deadline.
    const studentPage: Page = await student.newPage();
    await studentPage.goto('/assignments');
    await expect(
      studentPage.getByRole('list', { name: 'My assignments' }),
    ).toContainText('Synthetic essay 1');
    await expect(
      studentPage.getByRole('list', { name: 'My assignments' }),
    ).toContainText('23:59');
    await expect(
      studentPage.getByText(
        'This is the assignment deadline, in the time zone',
      ),
    ).toBeVisible();
    await expect(
      studentPage.getByRole('heading', { name: 'Assignments you may manage' }),
    ).toHaveCount(0);

    // A student cannot author, edit or extend - not even for themselves.
    expect(
      (
        await post(student, '/api/assignments', {
          offeringId,
          title: 'Student-authored assignment',
          instructions: '',
          dueAt: '2027-06-30T21:59:00.000Z',
          dueTimeZone: 'Europe/Berlin',
          maxScore: '100',
        })
      ).status(),
    ).toBe(403);
    expect(
      (
        await post(student, `/api/assignments/${assignment.id}/update`, {
          dueAt: '2027-07-30T21:59:00.000Z',
          expectedVersion: '0',
        })
      ).status(),
    ).toBe(403);
    expect(
      (
        await post(student, `/api/assignments/${assignment.id}/extensions`, {
          enrollmentId: assignment.id,
          newDueAt: '2027-07-30T21:59:00.000Z',
          reason: 'Self-service extension attempt.',
        })
      ).status(),
    ).toBe(403);

    // The instructor records one student's extension through the form.
    await page
      .getByRole('button', { name: 'Extend one student on Synthetic essay 1' })
      .click();
    const extensionForm = page.getByRole('group', {
      name: "Record one student's extension",
      exact: true,
    });
    await extensionForm.getByLabel('Student', { exact: true }).selectOption({
      label: 'Synthetic Assignment Student',
    });
    await extensionForm
      .getByLabel('New deadline, wall clock in the zone below')
      .fill('2027-07-07T23:59');
    await extensionForm
      .getByLabel('IANA time zone for display')
      .fill('Africa/Cairo');
    await extensionForm
      .getByLabel('Reason')
      .fill('Documented illness, agreed with the module leader.');
    await extensionForm
      .getByRole('button', { name: 'Record extension' })
      .click();
    await expect(
      page.getByText('Extension recorded for that one student'),
    ).toBeVisible();
    await expect(
      page.getByRole('list', { name: 'Extensions for Synthetic essay 1' }),
    ).toContainText('Documented illness');

    const managed = await (
      await context.request.get('/api/assignments/managed')
    ).json();
    const extension = managed.items
      .find((row: { id: string }) => row.id === assignment.id)
      .extensions.at(0);
    // 23:59 Cairo summer time is 20:59 UTC.
    expect(extension).toMatchObject({
      assignmentId: assignment.id,
      newDueAt: '2027-07-07T20:59:00.000Z',
      reason: 'Documented illness, agreed with the module leader.',
      version: 0,
    });
    expect(
      (await context.request.get(`/api/assignments/${assignment.id}`)).status(),
    ).toBe(200);

    // The extended student sees the later effective deadline, and the base
    // assignment deadline remains visible so the change is explicit.
    await studentPage.reload();
    await expect(
      studentPage.getByText('This is your individually extended deadline.'),
    ).toBeVisible();
    await expect(
      studentPage.getByRole('list', { name: 'My assignments' }),
    ).toContainText('07 Jul 2027');
    await expect(
      studentPage.getByRole('list', { name: 'My assignments' }),
    ).toContainText('30 Jun 2027');

    // The second student in the same offering is untouched: one student's
    // extension never broadens to the cohort.
    const unaffectedPage: Page = await otherStudent.newPage();
    await unaffectedPage.goto('/assignments');
    await expect(
      unaffectedPage.getByRole('list', { name: 'My assignments' }),
    ).toContainText('30 Jun 2027');
    await expect(
      unaffectedPage.getByText(
        'This is the assignment deadline, in the time zone',
      ),
    ).toBeVisible();
    await expect(
      unaffectedPage.getByText('This is your individually extended deadline.'),
    ).toHaveCount(0);

    const unaffectedView = await (
      await otherStudent.request.get(`/api/assignments/${assignment.id}`)
    ).json();
    expect(unaffectedView).toMatchObject({
      effectiveDueAt: '2027-06-30T21:59:00.000Z',
      deadlineSource: 'ASSIGNMENT',
    });

    // A pre-publication maximum-score change is allowed and advances the shared
    // eligibility version, so any draft bound to the old version is stale.
    await page.getByRole('button', { name: 'Edit Synthetic essay 1' }).click();
    const editForm = page.getByRole('group', {
      name: 'Edit Synthetic essay 1',
      exact: true,
    });
    await editForm.getByLabel('Maximum score').fill('80');
    await editForm.getByRole('button', { name: 'Save assignment' }).click();
    await expect(
      page.getByText('Assignment updated. Eligibility-affecting changes'),
    ).toBeVisible();
    const rescored = await (
      await context.request.get(`/api/assignments/${assignment.id}`)
    ).json();
    expect(rescored).toMatchObject({
      maxScore: 80,
      eligibilityVersion: 2,
      resultsPublished: false,
    });

    // Once a result is published the maximum and the ordinary deadline are
    // frozen. The guard is activated by the marker a later slice will set.
    await pool.query(
      'UPDATE assignment SET results_published_at=clock_timestamp() WHERE id=$1',
      [assignment.id],
    );
    expect(
      (
        await post(context, `/api/assignments/${assignment.id}/update`, {
          maxScore: '50',
          expectedVersion: String(rescored.version),
        })
      ).status(),
    ).toBe(409);
    expect(
      (
        await post(context, `/api/assignments/${assignment.id}/extensions`, {
          enrollmentId: extension.enrollmentId,
          newDueAt: '2027-08-01T21:59:00.000Z',
          reason: 'Post-publication extension attempt.',
        })
      ).status(),
    ).toBe(409);

    await page.reload();
    await expect(
      page.getByText('A result has been published: the maximum score'),
    ).toBeVisible();
    await expect(
      page.getByRole('button', {
        name: 'Extend one student on Synthetic essay 1',
      }),
    ).toBeDisabled();
  } finally {
    await pool.query('DELETE FROM identity_attempt').catch(() => undefined);
    await pool.end();
    await student.close();
    await otherStudent.close();
  }
});
