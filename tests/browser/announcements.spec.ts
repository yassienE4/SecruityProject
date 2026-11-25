import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext } from '@playwright/test';
import {
  seedAcademicTerm,
  seedCourse,
  seedOffering,
  seedOrgUnit,
} from '../../apps/api/test/helpers/catalog';
import {
  seedAnnouncement,
  seedAnnouncementAuthority,
  seedOfferingMembership,
  seedReaderAuthority,
} from '../../apps/api/test/helpers/announcements';
import { previousTotpStep } from './totp-step';

const apiRequire = createRequire(resolve('apps/api/package.json'));
const { Pool } = apiRequire('pg');
const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';
/**
 * Markup a user could legitimately paste and that must be stored and shown as
 * characters, never as elements. It survives the WAF (which is the point: the
 * application-layer inertness has to hold for content that is actually stored).
 */
const STORED_MARKUP = '<b>bold</b></div><u>under</u> & <i>italic</i>';
/**
 * An active payload. Since #24 puts the pinned WAF in front of the real
 * application, this is now refused at the edge before the route is reached —
 * asserted explicitly below — so it is no longer the payload used to prove
 * rendering inertness. Both properties are proven, at the layer that owns them.
 */
const HOSTILE =
  '<img src=x onerror=alert(1)></div><script>window.__announcement=1</script>';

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

test('a publisher and a reader see scoped announcements in isolated contexts and hostile text stays inert', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(240000);
  const readerContext = await browser.newContext({ baseURL: origin });
  const outsiderContext = await browser.newContext({ baseURL: origin });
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
      [userId, personId, `announcement-${userId}@example.invalid`],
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
    const publisher = await enrolled(context, 'Synthetic browser publisher');
    const reader = await enrolled(readerContext, 'Synthetic browser reader');
    const outsider = await enrolled(
      outsiderContext,
      'Synthetic browser outsider',
    );
    expect(reader.userId).not.toBe(publisher.userId);
    expect(outsider.userId).not.toBe(reader.userId);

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
      name: 'Synthetic Announcement Faculty',
    });
    const department = await seedOrgUnit(pool, {
      kind: 'DEPARTMENT',
      parentId: faculty,
      code: `DEP-${short()}`,
      name: 'Synthetic Announcement Department',
    });
    const foreignDepartment = await seedOrgUnit(pool, {
      kind: 'DEPARTMENT',
      parentId: faculty,
      code: `DEP-${short()}`,
      name: 'Synthetic Foreign Department',
    });
    const termId = await seedAcademicTerm(pool, {
      code: `T-${short()}`,
      startsAt: new Date(Date.UTC(2027, 8, 1, 8, 0, 0)),
      endsAt: new Date(Date.UTC(2027, 11, 20, 18, 0, 0)),
      status: 'ACTIVE',
    });
    const courseCode = `AC-${short()}`;
    const offering = await seedOffering(pool, {
      courseId: await seedCourse(pool, {
        departmentId: department,
        code: courseCode,
        title: 'Synthetic Announced Course',
      }),
      termId,
      orgUnitId: department,
      sectionCode: 'A',
      status: 'OPEN',
    });
    const foreignOffering = await seedOffering(pool, {
      courseId: await seedCourse(pool, {
        departmentId: foreignDepartment,
        code: `FC-${short()}`,
      }),
      termId,
      orgUnitId: foreignDepartment,
      sectionCode: 'A',
      status: 'OPEN',
    });

    await seedAnnouncementAuthority(pool, {
      userId: publisher.userId,
      role: 'instructor',
      scopeType: 'OFFERING',
      scopeId: offering,
    });
    await seedOfferingMembership(pool, {
      personId: publisher.personId,
      offeringId: offering,
      kind: 'TEACHING',
    });
    await seedReaderAuthority(pool, {
      userId: reader.userId,
      role: 'student',
      scopeType: 'OFFERING',
      scopeId: offering,
    });
    await seedOfferingMembership(pool, {
      personId: reader.personId,
      offeringId: offering,
      kind: 'ENROLLMENT',
    });
    // Another offering the outsider has no membership in, with a published
    // announcement that must never surface in the reader's or outsider's page.
    const hiddenAnnouncement = await seedAnnouncement(pool, {
      offeringId: foreignOffering,
      createdBy: publisher.userId,
      title: 'Foreign private announcement',
      body: 'This must never be visible to the reader.',
    });

    // Publisher authors a draft and publishes it through the real Next proxy.
    await page.goto('/announcements');
    await expect(
      page.getByRole('heading', { name: 'Announcements', exact: true }),
    ).toBeVisible();
    await expect(page.getByRole('status')).toHaveCount(0);
    await page.getByLabel('Offering').selectOption(offering);
    await page.getByLabel('Title').fill('Synthetic hostile announcement');
    await page.getByLabel('Announcement text').fill(STORED_MARKUP);
    await page
      .getByRole('button', { name: 'Create draft', exact: true })
      .click();
    await expect(
      page.getByText('Draft created.', { exact: false }),
    ).toBeVisible();
    const managed = page.getByRole('list', {
      name: 'Announcements you can author',
    });
    await expect(
      managed.getByRole('article', {
        name: 'Managed announcement Synthetic hostile announcement',
      }),
    ).toContainText('DRAFT');
    await page
      .getByRole('button', {
        name: 'Publish “Synthetic hostile announcement”',
        exact: true,
      })
      .click();
    await expect(
      page.getByText('Published “Synthetic hostile announcement”', {
        exact: false,
      }),
    ).toBeVisible();

    // Reader sees exactly the published text, as text.
    const readerPage = await readerContext.newPage();
    await readerPage.goto('/announcements');
    const published = readerPage.getByRole('article', {
      name: 'Announcement Synthetic hostile announcement',
    });
    await expect(published).toBeVisible();
    await published
      .getByRole('button', {
        name: 'Read “Synthetic hostile announcement”',
        exact: true,
      })
      .click();
    const body = published.locator('.announcement-body');
    await expect(body).toHaveText(STORED_MARKUP);
    // The stored payload never became an element.
    await expect(published.locator('b')).toHaveCount(0);
    await expect(published.locator('u')).toHaveCount(0);
    await expect(published.locator('i')).toHaveCount(0);
    await expect(published.locator('img')).toHaveCount(0);
    await expect(published.locator('script')).toHaveCount(0);
    expect(
      await readerPage.evaluate(() => 'window.__announcement' in window),
    ).toBe(false);
    // It is emitted as literal source text, not decoded into markup.
    const html = await published.innerHTML();
    expect(html).toContain('&lt;b&gt;bold&lt;/b&gt;');
    expect(html).not.toContain('<b>');
    expect(html).not.toContain('<u>');
    expect(html).not.toContain('<script>');

    // The active payload is refused by the edge before the application sees it.
    // This used to be the rendering-inertness probe; now that the WAF is in the
    // path, the correct assertion is that it never reaches storage at all, and
    // that no announcement was created for it.
    const refused = await post(context, '/api/announcements', {
      offeringId: offering,
      title: 'Synthetic rejected announcement',
      body: HOSTILE,
    });
    expect(refused.status()).toBe(403);
    const rejected = await pool.query(
      'SELECT id FROM announcement WHERE title=$1',
      ['Synthetic rejected announcement'],
    );
    expect(rejected.rowCount).toBe(0);

    // The foreign announcement is absent from the listing and unreachable by id.
    await expect(
      readerPage.getByText('Foreign private announcement'),
    ).toHaveCount(0);
    const hiddenDetail = await readerContext.request.get(
      `/api/announcements/${hiddenAnnouncement}`,
    );
    expect(hiddenDetail.status()).toBe(403);
    expect(
      (await readerContext.request.get('/api/announcements')).status(),
    ).toBe(200);

    // The outsider gets no announcements at all.
    const outsiderPage = await outsiderContext.newPage();
    await outsiderPage.goto('/announcements');
    await expect(
      outsiderPage.getByText(
        'No announcement is currently published for your offerings.',
      ),
    ).toBeVisible();
    await expect(
      outsiderPage.getByText('Synthetic hostile announcement'),
    ).toHaveCount(0);
    expect(
      (
        await outsiderContext.request.post('/api/announcements', {
          headers: { origin },
          data: {
            offeringId: offering,
            title: 'Outsider draft',
            body: 'Outsider draft',
          },
        })
      ).status(),
    ).toBe(403);

    // Retirement withdraws it for the reader but keeps it for the author's view
    // with its audit history intact.
    await page
      .getByRole('button', {
        name: 'Retire “Synthetic hostile announcement”',
        exact: true,
      })
      .click();
    await expect(
      page.getByText('Retired “Synthetic hostile announcement”.', {
        exact: false,
      }),
    ).toBeVisible();
    await expect(
      page
        .getByRole('list', { name: 'Announcements you can author' })
        .getByRole('article', {
          name: 'Managed announcement Synthetic hostile announcement',
        }),
    ).toContainText('RETIRED');
    await readerPage.reload();
    await expect(
      readerPage.getByText('Synthetic hostile announcement'),
    ).toHaveCount(0);
    const retained = await pool.query(
      'SELECT status,body_plaintext FROM announcement WHERE id=(SELECT id FROM announcement WHERE title=$1)',
      ['Synthetic hostile announcement'],
    );
    expect(retained.rows[0]).toMatchObject({
      status: 'RETIRED',
      body_plaintext: STORED_MARKUP,
    });

    // Revoking membership removes reader access on the very next request.
    await pool.query(
      "UPDATE permission_relationship SET revoked_at=clock_timestamp() WHERE person_id=$1 AND offering_id=$2 AND kind='ENROLLMENT'",
      [reader.personId, offering],
    );
    expect(
      (await readerContext.request.get('/api/announcements')).status(),
    ).toBe(200);
    await readerPage.reload();
    await expect(
      readerPage.getByText('Synthetic hostile announcement'),
    ).toHaveCount(0);
  } finally {
    await pool.end();
    await readerContext.close();
    await outsiderContext.close();
  }
});
