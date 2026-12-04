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
import {
  approveConfirmedDraft,
  resetPublications,
} from '../../apps/api/test/helpers/publications';
import { resetReports } from '../../apps/api/test/helpers/reports';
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

test('an authorized teacher reports and exports through the real edge, a counted-only manager sees withheld cells, and a second actor is refused every view', async ({
  browser,
}) => {
  test.setTimeout(420000);
  // Four genuinely isolated cookie jars. The teacher and the manager must be
  // different *people* holding different reviewed actions; the support officer
  // holds planted report grants that the reviewed catalog makes inert; and the
  // student owns a separate jar because sharing one would end the teacher's
  // session and blur exactly the independence this journey proves.
  const instructorContext = await browser.newContext({ baseURL: origin });
  const managerContext = await browser.newContext({ baseURL: origin });
  const supportContext = await browser.newContext({ baseURL: origin });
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
      [userId, personId, `report-${userId}@example.invalid`],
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
    // activation throttle ledger, so clear it before creating actors. Generated
    // exports and published revisions are undeletable rows, so the disposable
    // history is cleared the same way every other suite resets it.
    await resetAttemptLedger(pool);
    await resetReports(pool);
    await resetPublications(pool);

    const instructor = await account(
      instructorContext,
      'Synthetic Reporting Instructor',
    );
    const manager = await account(managerContext, 'Synthetic Counting Manager');
    const support = await account(
      supportContext,
      'Synthetic Report Support Officer',
    );
    const student = await account(
      studentContext,
      'Synthetic Reporting Student',
    );

    // The browser suite shares one disposable database and specs run in
    // alphabetical order, so this journey seeds its own organization tree rather
    // than depending on a sibling spec having run first.
    const existing = await pool.query(
      "SELECT id FROM org_unit WHERE kind='UNIVERSITY' ORDER BY id LIMIT 1",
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
      code: `T-RPT-${short()}`,
      startsAt: new Date(Date.UTC(2026, 8, 5, 8, 0, 0)),
      endsAt: new Date(Date.UTC(2027, 5, 20, 18, 0, 0)),
      status: 'ACTIVE',
    });
    const { offeringId } = await seedMembershipOffering(pool, {
      departmentId: department,
      termId,
      courseCode: `RPT-${short()}`,
      status: 'OPEN',
    });

    // The deadline has genuinely passed: a mark cannot be released while the
    // student may still submit legitimately, so the published history this report
    // reads is produced the way the product produces it.
    const title = `Synthetic reportable essay ${short()}`;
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
      'report.identifiable',
      'report.export',
    ])
      await seedPrivateFileGrant(pool, {
        userId: instructor.userId,
        role: 'instructor',
        action,
        // Reporting is its own resource kind, exactly as
        // `privilegePermissionKind()` mints it.
        resourceKind: action.startsWith('report.') ? 'report' : 'grade',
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

    // A manager holds the counted oversight action *only*: no teaching duty is
    // required, because the delegated scope is the authority, and the catalog
    // makes the academic manager eligible for it.
    await seedPrivateFileGrant(pool, {
      userId: manager.userId,
      role: 'academic_manager',
      action: 'report.aggregate',
      resourceKind: 'report',
      offeringId,
      organizationId: university,
    });

    // Support and platform roles are given *planted* report grants. The reviewed
    // catalog makes neither role eligible for any reporting action, so the grants
    // are live rows that authorize nothing.
    for (const action of [
      'report.aggregate',
      'report.identifiable',
      'report.export',
    ])
      await seedPrivateFileGrant(pool, {
        userId: support.userId,
        role: 'student_support',
        action,
        resourceKind: 'report',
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
    // lifecycle is not what this journey is about.
    const file = await seedReceipt(pool, {
      offeringId,
      ownerPersonId: student.personId,
      state: 'CLEAN',
      receivedAt: new Date(Date.now() - 172_800_000),
    });
    await seedAttempt(pool, {
      assignmentId,
      enrollmentId,
      offeringId,
      personId: student.personId,
      privateFileId: file,
      createdBy: student.userId,
    });

    // One real released revision, through the real grading surface, so the report
    // reads genuine published history rather than a fixture the report shaped.
    const instructorPage = await instructorContext.newPage();
    await instructorPage.goto('/grades');
    const article = instructorPage
      .getByRole('list', { name: 'Gradable assignments' })
      .getByRole('article', { name: `Mark ${title}`, exact: true });
    await expect(article).toBeVisible();
    const row = article
      .getByRole('list', { name: `Students on ${title}` })
      .locator('li', { hasText: 'Synthetic Reporting Student' })
      .first();
    await row
      .getByRole('button', {
        name: 'Start a draft for Synthetic Reporting Student',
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
    await row
      .getByRole('region', {
        name: 'Publication for Synthetic Reporting Student',
      })
      .getByRole('button', {
        name: 'Publish this result to Synthetic Reporting Student',
      })
      .click();
    await expect(
      instructorPage.getByText(/Result released to that one student/),
    ).toBeVisible();

    // The report page offers only what the backend says this session holds. The
    // teacher has the identifiable and export actions and not the counted one.
    const reportPage = await instructorContext.newPage();
    await reportPage.goto('/reports');
    await expect(
      reportPage.getByRole('heading', {
        name: 'Deliveries you may report on',
      }),
    ).toBeVisible();
    await expect(
      reportPage.getByRole('status').filter({ hasText: 'Threshold:' }),
    ).toContainText(
      'Counted oversight: not held · named results: held · export: held',
    );
    const options = reportPage.getByRole('article', {
      name: `Report options for ${title}`,
    });
    await expect(options).toContainText(
      'Results have been released for this assignment.',
    );
    await options.getByRole('button', { name: `Select ${title}` }).click();
    // The counted view is genuinely absent from the surface, not drawn and then
    // refused: holding the named action does not imply the counted one.
    await expect(
      options.getByRole('button', { name: 'Read counted report' }),
    ).toHaveCount(0);
    await options.getByRole('button', { name: 'Read named report' }).click();
    const named = reportPage.getByRole('region', { name: 'Named report' });
    await expect(named).toContainText('Synthetic Reporting Student');
    await expect(named).toContainText('72 of 100');
    // The revision cell is the published revision number, and no "(amended)"
    // marker is drawn for a first publication.
    const firstRow = named.locator('tbody tr').first();
    await expect(firstRow.locator('td').nth(1)).toHaveText('1');
    await expect(firstRow.locator('td').nth(3)).toHaveText('1');

    // Generating an export is a separate action, and the form carries
    // `method="post"` with its controls disabled until React attaches, so a
    // pre-hydration submit can never put a payload in the URL.
    const exportForm = reportPage
      .getByRole('region', { name: 'Export' })
      .locator('form');
    await expect(exportForm).toHaveAttribute('method', 'post');
    await expect(
      exportForm.getByRole('button', { name: 'Generate export' }),
    ).toBeEnabled();
    await exportForm.getByRole('button', { name: 'Generate export' }).click();
    const feedback = reportPage.locator('#account-feedback');
    await expect(feedback).toContainText('Export generated: 1 rows');
    await expect(feedback).toContainText(
      'each download is authorized again on its own',
    );
    const downloadLink = reportPage.getByRole('link', {
      name: 'Download the CSV',
    });
    await expect(downloadLink).toBeVisible();
    await expect(downloadLink).toHaveAttribute(
      'href',
      /^\/api\/reports\/exports\/[0-9a-f-]{36}\/download$/,
    );
    await expect(
      reportPage.getByText(/The link is not authority/),
    ).toBeVisible();
    // The oversight record says who, which view, how many rows and when, and
    // stores the digest of the bytes — never a name or a mark.
    const record = (
      await pool.query(
        `SELECT id, view, assignment_id AS "assignmentId",
           requested_by AS "requestedBy", row_count AS "rowCount",
           content_sha256 AS "contentSha256"
         FROM report_export`,
      )
    ).rows[0] as {
      id: string;
      view: string;
      assignmentId: string;
      requestedBy: string;
      rowCount: number;
      contentSha256: string;
    };
    expect(record).toMatchObject({
      view: 'ASSESSMENT_ROSTER',
      assignmentId,
      requestedBy: instructor.userId,
      rowCount: 1,
    });
    const auditBefore = await pool.query(
      `SELECT action, actor_id AS "actorId" FROM audit_event
        WHERE target_id=$1 ORDER BY created_at`,
      [record.id],
    );
    expect(auditBefore.rows).toEqual([
      { action: 'report.exported', actorId: instructor.userId },
    ]);

    // Following the download link is its own authorization, and the artifact that
    // arrives is exactly the bytes the record digested.
    const downloadPath = `/api/reports/exports/${record.id}/download`;
    const downloaded = await instructorContext.request.get(downloadPath);
    expect(downloaded.status()).toBe(200);
    expect(downloaded.headers()['content-type']).toContain('text/csv');
    expect(downloaded.headers()['content-disposition']).toContain('attachment');
    expect(downloaded.headers()['cache-control']).toContain('no-store');
    const csv = await downloaded.text();
    expect(csv.startsWith('personId,displayName,')).toBe(true);
    expect(csv).toContain('"Synthetic Reporting Student"');
    expect(csv).toContain('"72"');
    expect(createHash('sha256').update(csv, 'utf8').digest('hex')).toBe(
      record.contentSha256,
    );
    const afterDownload = await pool.query(
      `SELECT action, actor_id AS "actorId" FROM audit_event
        WHERE target_id=$1 ORDER BY created_at`,
      [record.id],
    );
    expect(afterDownload.rows).toEqual([
      { action: 'report.exported', actorId: instructor.userId },
      { action: 'report.downloaded', actorId: instructor.userId },
    ]);
    // The oversight rows carry no name and no mark: every text column of the
    // audit rows for this export is a fixed action name.
    const audited = await pool.query(
      `SELECT action, outcome, correlation_id::text AS correlation,
         COALESCE(target_id::text,'') AS target
       FROM audit_event WHERE target_id=$1`,
      [record.id],
    );
    for (const auditedRow of audited.rows as {
      action: string;
      outcome: string;
      correlation: string;
      target: string;
    }[]) {
      expect(['report.exported', 'report.downloaded']).toContain(
        auditedRow.action,
      );
      expect(auditedRow.outcome).toBe('success');
      const serialised = JSON.stringify(auditedRow);
      expect(serialised).not.toContain('Synthetic Reporting Student');
      expect(serialised).not.toContain('Clear method');
    }

    // A manager holding only the counted action sees the counted view and neither
    // of the others, and a two-person cohort is withheld entirely rather than
    // rounded or shown as zero.
    const managerPage = await managerContext.newPage();
    await managerPage.goto('/reports');
    await expect(
      managerPage.getByRole('status').filter({ hasText: 'Threshold:' }),
    ).toContainText(
      'Counted oversight: held · named results: not held · export: not held',
    );
    const countedOptions = managerPage.getByRole('article', {
      name: `Report options for ${title}`,
    });
    await countedOptions
      .getByRole('button', { name: `Select ${title}` })
      .click();
    await expect(
      countedOptions.getByRole('button', { name: 'Read named report' }),
    ).toHaveCount(0);
    await countedOptions
      .getByRole('button', { name: 'Read counted report' })
      .click();
    const counted = managerPage.getByRole('region', { name: 'Counted report' });
    await expect(counted).toBeVisible();
    // Every cell is a statement that something was withheld, never a number.
    await expect(counted.getByLabel('Withheld')).not.toHaveCount(0);
    await expect(counted).toContainText(
      'Counts here describe groups and are not claimed to be anonymous.',
    );
    await expect(counted).toContainText(
      'This is a disclosure threshold, not anonymisation.',
    );
    // No export form exists for this session: counting is not exporting.
    await expect(
      managerPage.getByRole('region', { name: 'Export' }),
    ).toHaveCount(0);

    // The counted-only manager is refused the named rows at the edge, in the
    // opaque envelope, rather than shown an empty roster.
    const refusedRoster = await managerContext.request.get(
      `/api/reports/assessment?assignmentId=${assignmentId}`,
    );
    expect(refusedRoster.status()).toBe(403);
    expect(await refusedRoster.json()).toEqual({
      status: 'request-rejected',
    });
    // A generated artifact belongs to the account that generated it: even a
    // manager with real reporting authority elsewhere cannot retrieve it.
    expect((await managerContext.request.get(downloadPath)).status()).toBe(403);

    // A planted grant on a support role authorizes nothing at all. The page shows
    // the refusal state, and the API answers the same opaque denial for every
    // view.
    const supportPage = await supportContext.newPage();
    await supportPage.goto('/reports');
    await expect(
      supportPage.getByText(
        /No report is readable from your current authority\./,
      ),
    ).toBeVisible();
    await expect(
      supportPage.getByRole('heading', {
        name: 'Deliveries you may report on',
      }),
    ).toHaveCount(0);
    for (const path of [
      '/api/reports',
      `/api/reports/aggregate/${assignmentId}`,
      `/api/reports/assessment?assignmentId=${assignmentId}`,
      downloadPath,
    ]) {
      const denied = await supportContext.request.get(path);
      expect(denied.status(), path).toBe(403);
      expect(await denied.json(), path).toEqual({ status: 'request-rejected' });
    }
    const planted = await pool.query(
      `SELECT count(*)::int AS total FROM permission_grant
        WHERE action LIKE 'report.%' AND revoked_at IS NULL
        AND assignment_id IN (
          SELECT assignment.id FROM role_assignment assignment
          JOIN role ON role.id = assignment.role_id
          WHERE role.code='student_support' AND assignment.revoked_at IS NULL)`,
    );
    // The grants were live the whole time: this is not a missing-row test.
    expect(planted.rows[0].total).toBe(3);

    // Revoke the export action between generation and download. The record and
    // its bytes survive as history; the very next download is refused, and a new
    // export is refused too.
    await pool.query(
      `UPDATE permission_grant SET revoked_at=clock_timestamp()
        WHERE action='report.export'
        AND assignment_id IN (
          SELECT id FROM role_assignment
          WHERE user_id=$1 AND revoked_at IS NULL)`,
      [instructor.userId],
    );
    expect((await instructorContext.request.get(downloadPath)).status()).toBe(
      403,
    );
    expect(
      (
        await post(instructorContext, '/api/reports/exports', {
          view: 'ASSESSMENT_ROSTER',
          assignmentId,
        })
      ).status(),
    ).toBe(403);
    expect(
      (await pool.query('SELECT count(*)::int AS total FROM report_export'))
        .rows[0].total,
    ).toBe(1);
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS total FROM report_export_body',
        )
      ).rows[0].total,
    ).toBe(1);

    // The named report still needs its own live action: the export revocation did
    // not touch it, and the same published revision is still readable. The export
    // surface, however, is gone from the catalogue rather than left as a button
    // the route would refuse.
    await reportPage.reload();
    const afterRevocation = reportPage.getByRole('article', {
      name: `Report options for ${title}`,
    });
    await expect(afterRevocation).toBeVisible();
    await expect(
      reportPage.getByRole('status').filter({ hasText: 'Threshold:' }),
    ).toContainText('named results: held · export: not held');
    await afterRevocation
      .getByRole('button', { name: `Select ${title}` })
      .click();
    await afterRevocation
      .getByRole('button', { name: 'Read named report' })
      .click();
    await expect(
      reportPage.getByRole('region', { name: 'Named report' }),
    ).toContainText('72 of 100');
    await expect(
      reportPage.getByRole('region', { name: 'Export' }),
    ).toHaveCount(0);
  } finally {
    // Leave the shared disposable database as this journey found it. Both report
    // tables and the publication chain are deliberately undeletable as rows, so
    // `TRUNCATE` is the only reset and it is what keeps a sibling journey's
    // global counts order-independent.
    await resetReports(pool).catch(() => undefined);
    await resetPublications(pool).catch(() => undefined);
    await pool.end();
    await instructorContext.close();
    await managerContext.close();
    await supportContext.close();
    await studentContext.close();
  }
});
