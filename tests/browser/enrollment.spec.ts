import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext } from '@playwright/test';
import {
  seedAcademicTerm,
  seedOrgUnit,
} from '../../apps/api/test/helpers/catalog';
import {
  seedMembershipAuthority,
  seedMembershipOffering,
  seedTeachingRole,
} from '../../apps/api/test/helpers/membership';
import { resetAttemptLedger } from '../../apps/api/test/helpers/attempts';
import { previousTotpStep } from './totp-step';

const apiRequire = createRequire(resolve('apps/api/package.json'));
const { Pool } = apiRequire('pg');
const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';

/**
 * Minimal RFC 6238 code so the browser journey owns its own authenticator and
 * does not depend on API test module resolution.
 */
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

test('a delegated registrar enrolls and withdraws a student through the real Next to Nest path while a second context is refused', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(180000);
  const student = await browser.newContext({ baseURL: origin });
  const pool = new Pool({
    connectionString: process.env.MIGRATION_DATABASE_URL,
  });
  try {
    // The browser suite shares one database and one loopback client address with
    // the activation throttle ledger, so clear it before creating actors. Without
    // this the spec is order-dependent: earlier journeys spend the shared 30/15min
    // bucket and a later activation is refused with 403 for reasons unrelated to
    // what this case is proving. The limiter itself is unchanged and is asserted
    // directly in the invitation and MFA specs.
    await resetAttemptLedger(pool);
    const registrarId = randomUUID();
    const registrarPerson = randomUUID();
    const registrarToken = randomBytes(32).toString('base64url');
    await pool.query('INSERT INTO person (id,display_name) VALUES ($1,$2)', [
      registrarPerson,
      'Synthetic enrollment registrar',
    ]);
    await pool.query(
      "INSERT INTO user_account (id,person_id,email_canonical,status) VALUES ($1,$2,$3,'INVITED')",
      [
        registrarId,
        registrarPerson,
        `registrar-${registrarId}@example.invalid`,
      ],
    );
    // The suite activates every actor from one address; give each a fresh budget.
    await pool.query('DELETE FROM identity_attempt');
    await pool.query(
      "INSERT INTO action_token(id,user_id,purpose,token_hash,expires_at) VALUES ($1,$2,'INVITATION',$3,clock_timestamp()+interval '10 minutes')",
      [
        randomUUID(),
        registrarId,
        createHash('sha256').update(registrarToken).digest('hex'),
      ],
    );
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
    async function member(actor: BrowserContext, name: string) {
      const userId = randomUUID();
      const personId = randomUUID();
      const token = randomBytes(32).toString('base64url');
      const email = `member-${userId}@example.invalid`;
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
      return { userId, personId, email, token };
    }

    await activate(context, registrarToken);

    const existing = await pool.query(
      "SELECT id FROM org_unit WHERE kind='UNIVERSITY'",
    );
    const university =
      (existing.rows[0]?.id as string | undefined) ??
      (await seedOrgUnit(pool, {
        kind: 'UNIVERSITY',
        code: 'SYNTH-UNI',
        name: 'Synthetic University',
      }));
    const faculty = await seedOrgUnit(pool, {
      kind: 'FACULTY',
      parentId: university,
      code: `FAC-${short()}`,
      name: 'Synthetic Browser Faculty',
    });
    const department = await seedOrgUnit(pool, {
      kind: 'DEPARTMENT',
      parentId: faculty,
      code: `DEP-${short()}`,
      name: 'Synthetic Browser Department',
    });
    const foreignFaculty = await seedOrgUnit(pool, {
      kind: 'FACULTY',
      parentId: university,
      code: `FAC-${short()}`,
      name: 'Synthetic Foreign Faculty',
    });
    const foreignDepartment = await seedOrgUnit(pool, {
      kind: 'DEPARTMENT',
      parentId: foreignFaculty,
      code: `DEP-${short()}`,
      name: 'Synthetic Foreign Department',
    });
    await seedMembershipAuthority(pool, {
      userId: registrarId,
      scopeType: 'ORG_UNIT',
      scopeId: department,
    });
    const termId = await seedAcademicTerm(pool, {
      code: `T-${short()}`,
      startsAt: new Date(Date.UTC(2027, 8, 1, 8, 0, 0)),
      endsAt: new Date(Date.UTC(2027, 11, 20, 18, 0, 0)),
      status: 'ACTIVE',
    });
    const courseCode = `CRS-${short()}`;
    const { offeringId } = await seedMembershipOffering(pool, {
      departmentId: department,
      termId,
      courseCode,
      status: 'OPEN',
    });
    const foreign = await seedMembershipOffering(pool, {
      departmentId: foreignDepartment,
      termId,
      courseCode: `CRS-${short()}`,
      status: 'OPEN',
    });

    const participant = await member(student, 'Synthetic Browser Student');

    await page.goto('/enrollment');
    await expect(
      page.getByRole('heading', {
        name: 'Enrollment',
        level: 1,
        exact: true,
      }),
    ).toBeVisible();
    // Only the authorized offering is offered for administration; the sibling in
    // the same department is not, because the grant names one delivery.
    await expect(page.getByLabel('Offering to administer')).toHaveValue(
      offeringId,
    );
    const options = page.getByLabel('Offering to administer').locator('option');
    await expect(options).toHaveCount(1);
    await expect(options.first()).toContainText(courseCode);

    // An unknown address is refused exactly like an unauthorized one and never
    // becomes a directory lookup.
    await page
      .getByLabel('Student account email')
      .fill('absent-account@example.invalid');
    await page.getByRole('button', { name: 'Enroll student' }).click();
    await expect(
      page.getByText('Change rejected. Your permission or the course changed', {
        exact: false,
      }),
    ).toBeVisible();
    await expect(
      page.getByText('No students are enrolled in this course.'),
    ).toBeVisible();

    await page.getByLabel('Student account email').fill(participant.email);
    await page.getByRole('button', { name: 'Enroll student' }).click();
    await expect(page.getByText('Student enrolled.')).toBeVisible();
    await expect(
      page.getByRole('list', { name: 'Enrollment roster' }),
    ).toContainText('Synthetic Browser Student');

    // The second isolated context sees only its own membership, and the record
    // exists because a registrar acted — the student never enrolled themselves.
    const studentPage = await student.newPage();
    await studentPage.goto('/enrollment');
    await expect(
      studentPage.getByRole('list', { name: 'My enrollments' }),
    ).toContainText(courseCode);
    await expect(
      studentPage.getByText('You cannot manage enrollment in any course'),
    ).toBeVisible();
    // The side navigation hides what the API says this session cannot use; the
    // page above stays reachable by URL and answers with its own refusal.
    const studentNav = studentPage.getByRole('navigation', {
      name: 'Sections',
    });
    await expect(
      studentNav.getByRole('link', { name: 'Materials', exact: true }),
    ).toBeVisible();
    for (const hidden of ['Enrollment', 'Catalog', 'Grade drafts', 'Reports'])
      await expect(
        studentNav.getByRole('link', { name: hidden, exact: true }),
      ).toHaveCount(0);
    await expect(
      page
        .getByRole('navigation', { name: 'Sections' })
        .getByRole('link', { name: 'Enrollment', exact: true }),
    ).toBeVisible();
    expect((await post(student, `/api/memberships`, {})).status()).toBe(405);
    expect(
      (
        await student.request.post(
          `/api/memberships/offerings/${offeringId}/enrollments`,
          { data: { email: participant.email } },
        )
      ).status(),
    ).toBe(403);
    expect(
      (
        await student.request.get(`/api/memberships/offerings/${offeringId}`)
      ).status(),
    ).toBe(403);

    // Cross-scope administration is refused at the API, not merely hidden.
    expect(
      (
        await post(
          context,
          `/api/memberships/offerings/${foreign.offeringId}/enrollments`,
          { email: participant.email },
        )
      ).status(),
    ).toBe(403);
    expect(
      (
        await post(
          context,
          `/api/memberships/offerings/${foreign.offeringId}/enrollments`,
          { email: 'absent-account@example.invalid' },
        )
      ).status(),
    ).toBe(403);

    // Withdrawal through the real proxy takes effect on the student's next
    // protected request without any relogin.
    await page
      .getByRole('button', { name: 'Withdraw Synthetic Browser Student' })
      .click();
    await expect(
      page.getByText('Enrollment withdrawn. Access ends on the student'),
    ).toBeVisible();
    await expect(
      page.getByRole('list', { name: 'Enrollment roster' }),
    ).toContainText('WITHDRAWN');
    const afterWithdrawal = await (
      await student.request.get('/api/memberships')
    ).json();
    expect(
      afterWithdrawal.enrollments.find(
        (row: { offeringId: string }) => row.offeringId === offeringId,
      ),
    ).toMatchObject({ status: 'WITHDRAWN' });

    // The student's session is still valid — the membership changed, not the
    // authentication state — but the membership action is gone.
    expect((await student.request.get('/api/memberships')).status()).toBe(200);
    expect(
      (
        await student.request.post(
          `/api/memberships/offerings/${offeringId}/enrollments`,
          { data: { email: participant.email } },
        )
      ).status(),
    ).toBe(403);

    // The unrelated registrar gets no data and no mutation, and the foreign
    // faculty grant never reaches this department.
    await pool.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
      [registrarId],
    );
    await seedMembershipAuthority(pool, {
      userId: registrarId,
      scopeType: 'ORG_UNIT',
      scopeId: foreignFaculty,
    });
    expect(
      (
        await context.request.get(`/api/memberships/offerings/${offeringId}`)
      ).status(),
    ).toBe(403);
    await page.reload();
    await expect(
      page.getByText('You cannot manage enrollment in any course.'),
    ).toBeVisible();
  } finally {
    await pool.end();
    await student.close();
  }
});

test('a delegated registrar cannot grant a teaching title but can staff a reviewed role, and revocation bites immediately', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(180000);
  const staff = await browser.newContext({ baseURL: origin });
  const pool = new Pool({
    connectionString: process.env.MIGRATION_DATABASE_URL,
  });
  try {
    // The browser suite shares one database and one loopback client address with
    // the activation throttle ledger, so clear it before creating actors. Without
    // this the spec is order-dependent: earlier journeys spend the shared 30/15min
    // bucket and a later activation is refused with 403 for reasons unrelated to
    // what this case is proving. The limiter itself is unchanged and is asserted
    // directly in the invitation and MFA specs.
    await resetAttemptLedger(pool);
    const registrarId = randomUUID();
    const registrarPerson = randomUUID();
    const registrarToken = randomBytes(32).toString('base64url');
    await pool.query('INSERT INTO person (id,display_name) VALUES ($1,$2)', [
      registrarPerson,
      'Synthetic staffing registrar',
    ]);
    await pool.query(
      "INSERT INTO user_account (id,person_id,email_canonical,status) VALUES ($1,$2,$3,'INVITED')",
      [registrarId, registrarPerson, `staffing-${registrarId}@example.invalid`],
    );
    // The suite activates every actor from one address; give each a fresh budget.
    await pool.query('DELETE FROM identity_attempt');
    await pool.query(
      "INSERT INTO action_token(id,user_id,purpose,token_hash,expires_at) VALUES ($1,$2,'INVITATION',$3,clock_timestamp()+interval '10 minutes')",
      [
        randomUUID(),
        registrarId,
        createHash('sha256').update(registrarToken).digest('hex'),
      ],
    );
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
    async function member(actor: BrowserContext, name: string) {
      const userId = randomUUID();
      const personId = randomUUID();
      const token = randomBytes(32).toString('base64url');
      const email = `staff-${userId}@example.invalid`;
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

    await activate(context, registrarToken);
    const existing = await pool.query(
      "SELECT id FROM org_unit WHERE kind='UNIVERSITY'",
    );
    const university =
      (existing.rows[0]?.id as string | undefined) ??
      (await seedOrgUnit(pool, {
        kind: 'UNIVERSITY',
        code: 'SYNTH-UNI',
        name: 'Synthetic University',
      }));
    const faculty = await seedOrgUnit(pool, {
      kind: 'FACULTY',
      parentId: university,
      code: `FAC-${short()}`,
      name: 'Synthetic Staffing Faculty',
    });
    const department = await seedOrgUnit(pool, {
      kind: 'DEPARTMENT',
      parentId: faculty,
      code: `DEP-${short()}`,
      name: 'Synthetic Staffing Department',
    });
    await seedMembershipAuthority(pool, {
      userId: registrarId,
      scopeType: 'ORG_UNIT',
      scopeId: department,
    });
    const termId = await seedAcademicTerm(pool, {
      code: `T-${short()}`,
      startsAt: new Date(Date.UTC(2027, 8, 1, 8, 0, 0)),
      endsAt: new Date(Date.UTC(2027, 11, 20, 18, 0, 0)),
      status: 'ACTIVE',
    });
    const { offeringId } = await seedMembershipOffering(pool, {
      departmentId: department,
      termId,
      courseCode: `CRS-${short()}`,
      status: 'OPEN',
    });

    const instructor = await member(staff, 'Synthetic Browser Instructor');

    await page.goto('/enrollment');
    await page.getByLabel('Offering to administer').selectOption(offeringId);

    // Claiming a lecturer title is not a way to obtain it: without the reviewed
    // role the duty is refused and no teaching row appears.
    await page.getByLabel('Staff account email').fill(instructor.email);
    await page.getByLabel('Duty').selectOption('INSTRUCTOR');
    await page.getByRole('button', { name: 'Assign teaching duty' }).click();
    await expect(
      page.getByText('Change rejected. Your permission or the course changed', {
        exact: false,
      }),
    ).toBeVisible();
    await expect(
      page.getByText('No staff are assigned to this course.'),
    ).toBeVisible();

    // A teaching duty is what makes the reviewed role's grant reachable on this
    // delivery, so the grade read is still denied before staffing and allowed
    // afterwards.
    const gradeResource = randomUUID();
    await pool.query(
      'INSERT INTO permission_resource(id,offering_id,owner_person_id,kind,label,published,clean) VALUES ($1,$2,$3,$4,$5,true,true)',
      [
        gradeResource,
        offeringId,
        instructor.personId,
        'grade',
        'Synthetic browser grade',
      ],
    );
    await seedTeachingRole(pool, {
      userId: instructor.userId,
      role: 'instructor',
      scopeType: 'OFFERING',
      scopeId: offeringId,
      actions: ['grade.read'],
    });
    expect(
      (
        await staff.request.get(
          `/api/permission-probe/resources/${gradeResource}`,
        )
      ).status(),
    ).toBe(403);

    await page.getByLabel('Staff account email').fill(instructor.email);
    await page.getByRole('button', { name: 'Assign teaching duty' }).click();
    await expect(page.getByText('Teaching duty assigned.')).toBeVisible();
    await expect(
      page.getByRole('list', { name: 'Teaching roster' }),
    ).toContainText('INSTRUCTOR');
    expect(
      (
        await staff.request.get(
          `/api/permission-probe/resources/${gradeResource}`,
        )
      ).status(),
    ).toBe(200);

    // Revocation through the real proxy takes effect on the next protected
    // request, with no relogin and no reissued token.
    await page
      .getByRole('button', { name: 'Revoke Synthetic Browser Instructor' })
      .click();
    await expect(
      page.getByText('Teaching duty revoked. Access ends on the person'),
    ).toBeVisible();
    expect(
      (
        await staff.request.get(
          `/api/permission-probe/resources/${gradeResource}`,
        )
      ).status(),
    ).toBe(403);
    // The reviewed role itself was not stripped; only the offering duty was.
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS total FROM role_assignment a JOIN role r ON r.id=a.role_id WHERE a.user_id=$1 AND r.code='instructor' AND a.revoked_at IS NULL",
          [instructor.userId],
        )
      ).rows[0].total,
    ).toBe(1);
    // A revoked duty is history, not a deletion.
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS total FROM teaching_assignment WHERE offering_id=$1 AND revoked_at IS NOT NULL',
          [offeringId],
        )
      ).rows[0].total,
    ).toBe(1);

    // The staff actor holds no membership administration authority at all.
    expect(
      (
        await staff.request.post(
          `/api/memberships/offerings/${offeringId}/teaching`,
          { data: { email: instructor.email, duty: 'INSTRUCTOR' } },
        )
      ).status(),
    ).toBe(403);
    expect(
      (
        await staff.request.get(`/api/memberships/offerings/${offeringId}`)
      ).status(),
    ).toBe(403);
  } finally {
    await pool.end();
    await staff.close();
  }
});
