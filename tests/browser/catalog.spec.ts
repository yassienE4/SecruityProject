import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext } from '@playwright/test';
import {
  seedAcademicTerm,
  seedCatalogAuthority,
  seedCourse,
  seedOffering,
  seedOrgUnit,
} from '../../apps/api/test/helpers/catalog';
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

test('a department-scoped registrar administers its catalog while an unrelated actor is denied', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(180000);
  const outsider = await browser.newContext({ baseURL: origin });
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

  async function enrolled(actor: BrowserContext, name: string) {
    const userId = randomUUID();
    const personId = randomUUID();
    const token = randomBytes(32).toString('base64url');
    await pool.query('INSERT INTO person (id,display_name) VALUES ($1,$2)', [
      personId,
      name,
    ]);
    await pool.query(
      "INSERT INTO user_account (id,person_id,email_canonical,status) VALUES ($1,$2,$3,'INVITED')",
      [userId, personId, `catalog-${userId}@example.invalid`],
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
    const registrar = await enrolled(context, 'Synthetic scoped registrar');
    const stranger = await enrolled(outsider, 'Synthetic unrelated actor');
    expect(stranger.userId).not.toBe(registrar.userId);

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
    const departmentCode = `DEP-${short()}`;
    const department = await seedOrgUnit(pool, {
      kind: 'DEPARTMENT',
      parentId: faculty,
      code: departmentCode,
      name: 'Synthetic Browser Department',
    });
    const otherFaculty = await seedOrgUnit(pool, {
      kind: 'FACULTY',
      parentId: university,
      code: `FAC-${short()}`,
      name: 'Synthetic Foreign Faculty',
    });
    const otherDepartment = await seedOrgUnit(pool, {
      kind: 'DEPARTMENT',
      parentId: otherFaculty,
      code: `DEP-${short()}`,
      name: 'Synthetic Foreign Department',
    });

    // Registry authority for university-wide term reference data, and catalog
    // authority for exactly one department. The two are separate grants: a term
    // grant never widens catalog reach, and the department grant never reaches a
    // sibling department.
    await seedCatalogAuthority(pool, {
      userId: registrar.userId,
      scopeType: 'UNIVERSITY',
      actions: ['term.read', 'term.create', 'term.update'],
    });
    await seedCatalogAuthority(pool, {
      userId: registrar.userId,
      scopeType: 'ORG_UNIT',
      scopeId: department,
      actions: [
        'organization.read',
        'organization.update',
        'catalog.read',
        'catalog.create',
        'catalog.update',
        'offering.read',
        'offering.create',
        'offering.update',
        'offering.lifecycle',
      ],
    });

    const seededTerm = await seedAcademicTerm(pool, {
      code: `T-${short()}`,
      startsAt: new Date(Date.UTC(2027, 8, 1, 8, 0, 0)),
      endsAt: new Date(Date.UTC(2027, 11, 20, 18, 0, 0)),
      status: 'ACTIVE',
    });
    const seededCourse = await seedCourse(pool, {
      departmentId: department,
      code: `CRS-${short()}`,
    });
    // A repeat is a separate offering; this one is already archived so the
    // read-only rule is visible in the same journey.
    const archived = await seedOffering(pool, {
      courseId: seededCourse,
      termId: seededTerm,
      orgUnitId: department,
      sectionCode: 'Z',
      status: 'ARCHIVED',
    });

    await page.goto('/catalog');
    await expect(
      page.getByRole('heading', {
        name: 'Organization, catalog and offering administration',
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole('list', { name: 'Visible organizations' }),
    ).toBeVisible();
    await expect(
      page.getByRole('article', { name: `Offering ${archived}` }),
    ).toContainText('Archived and read-only.');

    // Allowed mutation through the real Next proxy: rename the department.
    const renamed = `Synthetic Renamed Department ${short()}`;
    await page.getByLabel(`Name for ${departmentCode}`).fill(renamed);
    await page
      .getByRole('button', { name: `Rename ${departmentCode}`, exact: true })
      .click();
    await expect(
      page.getByText(`Renamed ${departmentCode}.`, { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('list', { name: 'Visible organizations' }),
    ).toContainText(renamed);

    // A new term is university reference data, so it is created and activated
    // here, then used for a term-specific offering.
    const termCode = `BT-${short()}`;
    const local = (date: Date) =>
      new Date(date.getTime() - date.getTimezoneOffset() * 60000)
        .toISOString()
        .slice(0, 16);
    await page.getByLabel('Term code').fill(termCode);
    await page.getByLabel('Term name').fill('Synthetic Browser Term');
    await page
      .getByLabel('Starts at (your local time)')
      .fill(local(new Date(Date.UTC(2028, 0, 10, 9, 0, 0))));
    await page
      .getByLabel('Ends at (your local time)')
      .fill(local(new Date(Date.UTC(2028, 5, 10, 17, 0, 0))));
    await page
      .getByLabel('Time zone, such as Europe/Berlin')
      .fill('Europe/Lisbon');
    await page
      .getByRole('button', { name: 'Create term', exact: true })
      .click();
    await expect(page.getByText('Term created as planned.')).toBeVisible();
    // UTC instants render in the declared zone, never the browser default.
    await expect(
      page.getByRole('article', { name: `Term ${termCode}` }),
    ).toContainText('Europe/Lisbon');
    await page
      .getByRole('button', { name: `Activate ${termCode}`, exact: true })
      .click();
    await expect(
      page.getByRole('article', { name: `Term ${termCode}` }),
    ).toContainText('ACTIVE');

    const courseCode = `BC-${short()}`;
    await page.getByLabel('Department').selectOption(department);
    await page.getByLabel('Course code').fill(courseCode);
    await page.getByLabel('Course title').fill('Synthetic Browser Course');
    await page
      .getByRole('button', { name: 'Create course', exact: true })
      .click();
    await expect(
      page.getByText('Catalog course created in the selected department.'),
    ).toBeVisible();

    const createdCourses = await (
      await context.request.get('/api/catalog')
    ).json();
    const createdCourse = createdCourses.courses.find(
      (course: { code: string }) => course.code === courseCode,
    );
    expect(createdCourse).toBeTruthy();
    await page
      .getByLabel('Catalog course', { exact: true })
      .selectOption(createdCourse.id);
    const activeTerm = createdCourses.terms.find(
      (term: { code: string }) => term.code === termCode,
    );
    expect(activeTerm).toBeTruthy();
    await page.getByLabel('Term', { exact: true }).selectOption(activeTerm.id);
    await page.getByLabel('Section code').fill('A');
    await page.getByRole('button', { name: 'Create draft offering' }).click();
    await expect(
      page.getByText('Offering created as a draft.', { exact: false }),
    ).toBeVisible();
    const draft = page
      .getByRole('list', { name: 'Offering lifecycle' })
      .getByRole('article')
      .filter({ hasText: courseCode })
      .filter({ hasText: 'DRAFT' });
    await expect(draft).toBeVisible();
    await draft.getByRole('button', { name: 'Move to open' }).click();
    await expect(
      page
        .getByRole('list', { name: 'Offering lifecycle' })
        .getByRole('article')
        .filter({ hasText: courseCode })
        .filter({ hasText: 'OPEN' }),
    ).toBeVisible();

    const listed = await (await context.request.get('/api/catalog')).json();
    const visible = listed.organizations.map(
      (organization: { id: string }) => organization.id,
    );
    expect(visible).toContain(department);
    expect(visible).not.toContain(otherDepartment);
    expect(listed.terms.map((term: { id: string }) => term.id)).toContain(
      seededTerm,
    );

    // Cross-scope authority is denied at the API, not merely hidden in the UI.
    expect(
      (
        await post(context, '/api/catalog/courses', {
          departmentId: otherDepartment,
          code: `X-${short()}`,
          title: 'Synthetic cross-scope course',
        })
      ).status(),
    ).toBe(403);
    expect(
      (
        await post(
          context,
          `/api/catalog/organizations/${otherFaculty}/update`,
          {
            name: 'Synthetic foreign rename',
            expectedVersion: '0',
          },
        )
      ).status(),
    ).toBe(403);

    // The unrelated actor has no catalog grant: no data, no mutation.
    const strangerPage = await outsider.newPage();
    await strangerPage.goto('/catalog');
    await expect(
      strangerPage.getByText('Catalog unavailable. You need a catalog role.', {
        exact: false,
      }),
    ).toBeVisible();
    await expect(
      strangerPage.getByRole('heading', { name: 'Organizations', exact: true }),
    ).toHaveCount(0);
    expect((await outsider.request.get('/api/catalog')).status()).toBe(403);
    expect(
      (
        await post(outsider, '/api/catalog/terms', {
          code: `STR-${short()}`,
          name: 'Synthetic stranger term',
          startsAt: new Date(Date.UTC(2028, 0, 1)).toISOString(),
          endsAt: new Date(Date.UTC(2028, 5, 1)).toISOString(),
          timeZone: 'Europe/Berlin',
        })
      ).status(),
    ).toBe(403);
  } finally {
    await pool.end();
    await outsider.close();
  }
});
