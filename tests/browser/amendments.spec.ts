import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext } from '@playwright/test';
import {
  seedAcademicTerm,
  seedOrgUnit,
} from '../../apps/api/test/helpers/catalog';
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
import {
  approveConfirmedDraft,
  resetPublications,
} from '../../apps/api/test/helpers/publications';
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

test('one person proposes an exact correction, a different person approves it, and the student reads both revisions', async ({
  browser,
}) => {
  test.setTimeout(420000);
  // Three genuinely isolated cookie jars. The requester and the reviewer must be
  // different *people*: sharing a browser context would blur exactly the
  // independence rule this journey exists to prove.
  const instructorContext = await browser.newContext({ baseURL: origin });
  const coordinatorContext = await browser.newContext({ baseURL: origin });
  const studentContext = await browser.newContext({ baseURL: origin });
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
      [userId, personId, `amendment-${userId}@example.invalid`],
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
    // revisions and decided amendments are undeletable rows, so the disposable
    // history is cleared the same way every other suite resets it.
    await resetAttemptLedger(pool);
    await resetPublications(pool);
    const instructor = await account(
      instructorContext,
      'Synthetic Correcting Instructor',
    );
    const coordinator = await account(
      coordinatorContext,
      'Synthetic Independent Reviewer',
    );
    const student = await account(
      studentContext,
      'Synthetic Corrected Student',
    );

    // The browser suite shares one disposable database and specs run in
    // alphabetical order, so this journey may well be the first to need an
    // organization tree. It seeds its own rather than depending on a sibling
    // spec having run, which would make the order load-bearing.
    const existing = await pool.query(
      "SELECT id FROM org_unit WHERE kind='UNIVERSITY' ORDER BY id LIMIT 1",
    );
    const university =
      (existing.rows[0]?.id as string | undefined) ??
      (await seedOrgUnit(pool, {
        kind: 'UNIVERSITY',
        code: `AMD-UNI-${short()}`,
        name: 'Synthetic University of Amendment',
      }));
    const faculty =
      (
        await pool.query(
          "SELECT id FROM org_unit WHERE kind='FACULTY' AND parent_id=$1 LIMIT 1",
          [university],
        )
      ).rows[0]?.id ??
      (await seedOrgUnit(pool, {
        kind: 'FACULTY',
        parentId: university,
        code: `AMD-FAC-${short()}`,
        name: 'Synthetic Faculty of Amendment',
      }));
    const department =
      (
        await pool.query(
          "SELECT id FROM org_unit WHERE kind='DEPARTMENT' AND parent_id=$1 LIMIT 1",
          [faculty],
        )
      ).rows[0]?.id ??
      (await seedOrgUnit(pool, {
        kind: 'DEPARTMENT',
        parentId: faculty,
        code: `AMD-DEP-${short()}`,
        name: 'Synthetic Department of Amendment',
      }));
    const termId = await seedAcademicTerm(pool, {
      code: `T-AMD-${short()}`,
      startsAt: new Date(Date.UTC(2026, 8, 5, 8, 0, 0)),
      endsAt: new Date(Date.UTC(2027, 5, 20, 18, 0, 0)),
      status: 'ACTIVE',
    });
    const { offeringId } = await seedMembershipOffering(pool, {
      departmentId: department,
      termId,
      courseCode: `AMD-${short()}`,
      status: 'OPEN',
    });

    // The deadline has genuinely passed: a mark cannot be released while the
    // student may still submit legitimately.
    const title = 'Synthetic corrected report';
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
    for (const action of [
      'grade.draft',
      'grade.read',
      'grade.publish',
      'amendment.request',
    ])
      await seedPrivateFileGrant(pool, {
        userId: instructor.userId,
        role: 'instructor',
        action,
        resourceKind: 'grade',
        offeringId,
        organizationId: university,
      });

    // The reviewer holds the decision actions and a live duty, and deliberately
    // *no* `grade.read`: approving a correction is a different, narrower action
    // than reading marks, so the marking page cannot be where this happens.
    await seedTeachingDuty(pool, {
      userId: coordinator.userId,
      personId: coordinator.personId,
      offeringId,
      duty: 'COORDINATOR',
      changedBy: instructor.userId,
    });
    for (const action of ['amendment.approve', 'amendment.reject'])
      await seedPrivateFileGrant(pool, {
        userId: coordinator.userId,
        role: 'course_coordinator',
        action,
        resourceKind: 'grade',
        offeringId,
        organizationId: university,
      });

    const enrollmentId = await seedEnrollment(pool, {
      userId: student.userId,
      personId: student.personId,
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
        userId: student.userId,
        role: 'student',
        action,
        resourceKind: action === 'grade.read' ? 'grade' : 'attempt',
        offeringId,
        organizationId: university,
      });
    // A CLEAN receipt is the shape the submission journeys produce; the scan
    // lifecycle itself is not what this journey is about.
    const file = await seedReceipt(pool, {
      offeringId,
      ownerPersonId: student.personId,
      state: 'CLEAN',
      receivedAt: new Date(Date.now() - 172_800_000),
    });
    const attemptId = await seedAttempt(pool, {
      assignmentId,
      enrollmentId,
      offeringId,
      personId: student.personId,
      privateFileId: file,
      createdBy: student.userId,
    });

    // First revision: the instructor drafts, signs off and releases a mark
    // through the real #19 surface. An amendment cannot exist without one.
    const instructorPage = await instructorContext.newPage();
    await instructorPage.goto('/grades');
    const article = instructorPage
      .getByRole('list', { name: 'Gradable assignments' })
      .getByRole('article', { name: `Mark ${title}`, exact: true });
    await expect(article).toBeVisible();
    const studentRow = article.getByRole('list', {
      name: `Students on ${title}`,
    });
    const row = studentRow
      .locator('li', { hasText: 'Synthetic Corrected Student' })
      .first();
    await row
      .getByRole('button', {
        name: 'Start a draft for Synthetic Corrected Student',
      })
      .click();
    await row.getByLabel('Score (0 to 100)').fill('72');
    await row
      .getByLabel('Feedback (plain text, shown as written)')
      .fill('Clear method; the discussion of limitations is thin.');
    await row.getByRole('button', { name: 'Save draft' }).click();
    await expect(
      instructorPage.getByText(/Draft saved against the current eligibility/),
    ).toBeVisible();
    await row.getByRole('button', { name: 'Sign off this draft' }).click();
    await expect(
      instructorPage.getByText(/Draft signed off over this exact content/),
    ).toBeVisible();
    // SRS M03-03: the independent approval is recorded at the database seam
    // here; the approver journey itself is proven in publications.spec.ts.
    await approveConfirmedDraft(pool, { assignmentId });
    await instructorPage.reload();
    const publication = row.getByRole('region', {
      name: 'Publication for Synthetic Corrected Student',
    });
    await publication
      .getByRole('button', {
        name: 'Publish this result to Synthetic Corrected Student',
      })
      .click();
    await expect(
      instructorPage.getByText(/Result released to that one student/),
    ).toBeVisible();

    // Revision 1 is what the student reads, and it is already immutable: the
    // marking surface offers no way to edit it, only to propose a correction.
    const studentPage = await studentContext.newPage();
    await studentPage.goto('/results');
    const released = studentPage
      .getByRole('list', { name: 'Your results' })
      .getByRole('article', { name: `Result for ${title}`, exact: true });
    await expect(released).toContainText('Published result: 72 of 100');
    await expect(released).toContainText('revision 1');
    await expect(released.getByText(/Corrected result\./)).toHaveCount(0);

    const panel = row.getByRole('region', {
      name: 'Grade amendments for Synthetic Corrected Student',
    });
    await expect(panel).toBeVisible();
    await expect(panel).toContainText(
      'Published revision 1 stands at 72 of 100 and cannot be edited.',
    );
    // The proposal form carries `method="post"`: a native submit before React
    // attaches can never put the payload in the URL, browser history or a
    // `Referer` header. The same rule as every other client-handled form here.
    const proposalForm = panel.locator('form');
    expect(
      await proposalForm.evaluate((form) =>
        (form.getAttribute('method') ?? '').toLowerCase(),
      ),
    ).toBe('post');
    await panel.getByLabel('Proposed score (0 to 100)').fill('85');
    await panel
      .getByLabel('Proposed feedback (plain text, shown exactly as written)')
      .fill('Awarded the upper band: the second answer did apply the rubric.');
    await panel
      .getByLabel('Reason for the correction (at least ten characters)')
      .fill('The second answer was marked against the wrong rubric band.');
    await panel.getByRole('button', { name: 'Propose correction' }).click();
    await expect(
      instructorPage.getByText(
        /Correction proposed against exactly the published revision you read/,
      ),
    ).toBeVisible();

    // Proposing publishes nothing. The student still reads revision 1 at the
    // frozen denominator, because a proposal is not a decision.
    await studentPage.reload();
    await expect(released).toContainText('Published result: 72 of 100');
    expect(
      (await pool.query('SELECT count(*)::int AS total FROM grade_publication'))
        .rows[0].total,
    ).toBe(1);

    // The requester can see their own request and reads why they cannot decide
    // it themselves: independence is about people, and this is the same person.
    const ownRequests = await instructorContext.newPage();
    await ownRequests.goto('/amendments');
    const ownArticle = ownRequests
      .getByRole('list', { name: 'Correction requests' })
      .getByRole('article', { name: /^Correction request / })
      .first();
    await expect(ownArticle).toContainText('PENDING · revision 1');
    await expect(ownArticle).toContainText(
      'You proposed this request, so you cannot decide it.',
    );
    await expect(
      ownArticle.getByRole('button', { name: 'Approve exact request' }),
    ).toBeDisabled();

    // The reviewer is a different person holding a different action. They read
    // the exact payload they are asked to approve.
    const reviewerPage = await coordinatorContext.newPage();
    await reviewerPage.goto('/amendments');
    const reviewList = reviewerPage.getByRole('list', {
      name: 'Correction requests',
    });
    const pending = reviewList
      .getByRole('article', { name: /^Correction request / })
      .first();
    await expect(pending).toContainText('PENDING · revision 1');
    await expect(pending).toContainText(
      'Awarded the upper band: the second answer did apply the rubric.',
    );
    await expect(pending).toContainText(
      'The second answer was marked against the wrong rubric band.',
    );
    await expect(pending).toContainText('proposed score 85');
    const approve = pending.getByRole('button', {
      name: 'Approve exact request',
    });
    await expect(approve).toBeEnabled();
    await approve.click();
    await expect(
      reviewerPage.getByText(/Correction approved\. The proposed attempt/),
    ).toBeVisible();
    await expect(pending).toContainText('APPROVED · revision 1 → 2');

    // The approved payload is the next immutable revision, byte for byte, with
    // the denominator and the deadline carried forward unchanged.
    const revisions = await pool.query(
      `SELECT revision, score, feedback_plaintext AS feedback,
         maximum_score AS "maximumScore", attempt_id AS "attemptId"
       FROM grade_publication WHERE assignment_id=$1 ORDER BY revision`,
      [assignmentId],
    );
    expect(revisions.rows).toHaveLength(2);
    expect(revisions.rows[0]).toMatchObject({
      revision: 1,
      score: 72,
      maximumScore: 100,
      attemptId,
    });
    expect(revisions.rows[1]).toMatchObject({
      revision: 2,
      score: 85,
      maximumScore: 100,
      attemptId,
    });
    // SRS M07-02: at rest the corrected feedback is an AES-GCM envelope; the
    // student page below shows the plain text.
    expect(revisions.rows[1].feedback).toMatch(/^aegis-rec:v2:[0-9a-f-]{36}:/);
    expect(revisions.rows[1].feedback).not.toContain('upper band');

    // The student reads the correction, its reason, and every earlier revision.
    await studentPage.reload();
    await expect(released).toContainText('Published result: 85 of 100');
    await expect(released).toContainText('revision 2');
    await expect(released.getByText(/Corrected result\./)).toBeVisible();
    await expect(released).toContainText(
      'Reason recorded for the correction: The second answer was marked against the wrong rubric band.',
    );
    // A collapsed `<details>` is hidden from the accessibility tree, so the
    // earlier revisions are opened the way a student would open them.
    await released.getByText('Earlier published revisions (1)').click();
    const history = released.locator('details ol li');
    await expect(history).toHaveCount(1);
    await expect(history.first()).toContainText('Revision 1: 72 of 100');
    await expect(history.first()).toContainText(
      'Clear method; the discussion of limitations is thin.',
    );
    await expect(released.locator('blockquote').first()).toContainText(
      'Awarded the upper band: the second answer did apply the rubric.',
    );

    // A correction is final: the decision cannot be replayed, and there is no
    // route that edits a proposal in place. Both are refusals, not silent no-ops.
    const id = (await pool.query('SELECT id FROM grade_amendment LIMIT 1'))
      .rows[0].id as string;
    expect(
      (
        await post(coordinatorContext, `/api/amendments/${id}/decision`, {
          decision: 'REJECT',
          expectedVersion: 1,
        })
      ).status(),
    ).toBe(409);
    // The proxy has no edit shape for a proposal: the only methods on this path
    // are the read the reviewer used. A pre-hydration or hand-made POST to the
    // container itself is refused at the edge before it reaches Nest.
    const edited = await coordinatorContext.request.post(
      `/api/amendments/${id}`,
      { headers: { origin }, data: { proposedScore: 100 } },
    );
    expect(edited.status()).toBe(405);
    expect(edited.headers()['allow']).toBe('GET');
    expect(
      (await pool.query('SELECT count(*)::int AS total FROM grade_publication'))
        .rows[0].total,
    ).toBe(2);

    // The requester's marking surface now shows the approved history and offers
    // a fresh proposal against revision 2, not an edit of anything earlier.
    await instructorPage.reload();
    await expect(panel).toContainText('APPROVED · revision 1 → 2');
    await expect(
      panel.getByRole('article', { name: /^Amendment / }).first(),
    ).toContainText('APPROVED');
    await expect(panel.getByLabel('Proposed score (0 to 100)')).toHaveValue(
      '85',
    );
  } finally {
    // Leave the shared disposable database as this journey found it. The browser
    // suite is one database for every spec, and at least one sibling journey
    // counts `grade_draft` rows globally, so a correction left behind here would
    // make that spec's assertion order-dependent. `TRUNCATE` is the only way to
    // clear these rows: they are deliberately undeletable at the row level.
    await resetPublications(pool).catch(() => undefined);
    await pool.end();
    await instructorContext.close();
    await coordinatorContext.close();
    await studentContext.close();
  }
});
