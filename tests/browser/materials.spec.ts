import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  resetMaterials,
  seedMaterialGrant,
  seedMaterialMembership,
  seedMaterialScope,
} from '../../apps/api/test/helpers/materials';
import {
  eicarPdf,
  syntheticPdf,
} from '../../apps/api/test/helpers/private-files';
import { resetAttemptLedger } from '../../apps/api/test/helpers/attempts';
import { previousTotpStep } from './totp-step';

const apiRequire = createRequire(resolve('apps/api/package.json'));
const { Pool } = apiRequire('pg');
const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';
const cleanBytes = syntheticPdf('browser material journey clean');

/** Minimal RFC 6238 code so the journey owns its own authenticator. */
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

/**
 * Two isolated contexts through the real Next proxy to the real Nest backend and
 * a real ClamAV worker: a staff author uploads, drafts, publishes and finally
 * retires; a student in a separate context lists, downloads and loses access.
 */
test('staff publish a real clean PDF that an enrolled student downloads, and retirement withdraws it', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(300000);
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
      [userId, personId, `material-${userId}@example.invalid`],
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

  /** Submit the multipart form through the page, like a staff member would. */
  async function upload(actor: Page, name: string, bytes: Buffer) {
    await actor.getByLabel('PDF file').setInputFiles({
      name,
      mimeType: 'application/pdf',
      buffer: bytes,
    });
    await actor
      .getByRole('button', { name: 'Upload and create draft' })
      .click();
  }

  try {
    // The browser suite shares one database and one loopback address with the
    // activation throttle ledger, so clear it before creating actors.
    await resetAttemptLedger(pool);
    await resetMaterials(pool);
    const author = await enrolled(context, 'Synthetic material author');
    const reader = await enrolled(readerContext, 'Synthetic material reader');
    const outsider = await enrolled(
      outsiderContext,
      'Synthetic material outsider',
    );
    const scope = await seedMaterialScope(pool);
    const foreign = await seedMaterialScope(pool);

    await seedMaterialMembership(pool, {
      personId: author.personId,
      offeringId: scope.offering,
      kind: 'TEACHING',
    });
    for (const action of [
      'material.create',
      'material.edit',
      'material.publish',
    ])
      await seedMaterialGrant(pool, {
        userId: author.userId,
        role: 'instructor',
        action,
        scopeType: 'OFFERING',
        scopeId: scope.offering,
      });
    // Staff read published material through the same reviewed `learning.read`
    // action as readers, so the author needs it to download their own upload.
    await seedMaterialGrant(pool, {
      userId: author.userId,
      role: 'instructor',
      action: 'learning.read',
      resourceKind: 'learning',
      scopeType: 'OFFERING',
      scopeId: scope.offering,
    });
    await seedMaterialMembership(pool, {
      personId: reader.personId,
      offeringId: scope.offering,
      kind: 'ENROLLMENT',
    });
    await seedMaterialGrant(pool, {
      userId: reader.userId,
      role: 'student',
      action: 'learning.read',
      resourceKind: 'learning',
      scopeType: 'OFFERING',
      scopeId: scope.offering,
    });

    await page.goto('/materials');
    await expect(
      page.getByRole('heading', { name: 'Teaching materials', exact: true }),
    ).toBeVisible();

    // The offering picker is computed server-side from the live teaching duty,
    // so the foreign offering is never offered.
    const offering = page.getByLabel('Offering');
    await expect(
      offering.locator(`option[value="${scope.offering}"]`),
    ).toHaveCount(1);
    await expect(
      offering.locator(`option[value="${foreign.offering}"]`),
    ).toHaveCount(0);

    // Upload quarantines the PDF and creates a draft over the receipt.
    await page.getByLabel('Title').fill('Browser material week 1');
    await upload(page, 'browser-material.pdf', cleanBytes);
    await expect(
      page.getByText(/Upload quarantined and a draft created/),
    ).toBeVisible({ timeout: 60000 });
    const managed = page.getByRole('list', {
      name: 'Materials you can author',
    });
    const draft = managed.getByRole('article', {
      name: 'Managed material Browser material week 1',
    });
    await expect(draft).toContainText('DRAFT');

    // The scan is asynchronous; wait for the receipt to reach a terminal state
    // before publishing, then publish through the real route.
    const uploads = page.getByRole('article', {
      name: 'Upload browser-material.pdf',
    });
    await expect(uploads).toContainText(
      /Clean — may be published|Rejected by the scanner|Scan error/,
      { timeout: 180000 },
    );
    await expect(uploads).toContainText('Clean — may be published');
    await page
      .getByRole('button', {
        name: 'Publish “Browser material week 1”',
        exact: true,
      })
      .click();
    await expect(
      page.getByText('Published “Browser material week 1”', { exact: false }),
    ).toBeVisible();
    await expect(draft).toContainText('PUBLISHED');

    // The student, in a separate context, lists and downloads it.
    const readerPage = await readerContext.newPage();
    await readerPage.goto('/materials');
    const published = readerPage.getByRole('article', {
      name: 'Material Browser material week 1',
    });
    await expect(published).toBeVisible();
    const link = published.getByRole('link', {
      name: 'Download browser-material.pdf',
    });
    await expect(link).toHaveAttribute(
      'href',
      /\/api\/materials\/[0-9a-f-]{36}\/download$/,
    );
    const materialId = (await link.getAttribute('href'))!.split('/')[3]!;
    const download = await readerContext.request.get(
      `/api/materials/${materialId}/download`,
    );
    expect(download.status()).toBe(200);
    expect(download.headers()['content-type']).toBe('application/pdf');
    expect(download.headers()['x-content-type-options']).toBe('nosniff');
    expect(download.headers()['content-disposition']).toMatch(
      /^attachment; filename="browser-material\.pdf"/,
    );
    expect(Buffer.compare(Buffer.from(await download.body()), cleanBytes)).toBe(
      0,
    );

    // The author's own listing also resolves the download.
    expect(
      (
        await context.request.get(`/api/materials/${materialId}/download`)
      ).status(),
    ).toBe(200);

    // The outsider sees nothing and cannot download by identifier.
    const outsiderPage = await outsiderContext.newPage();
    await outsiderPage.goto('/materials');
    await expect(
      outsiderPage.getByText(
        'No material is currently published for your offerings.',
      ),
    ).toBeVisible();
    await expect(outsiderPage.getByText('Browser material week 1')).toHaveCount(
      0,
    );
    expect(
      (
        await outsiderContext.request.get(
          `/api/materials/${materialId}/download`,
        )
      ).status(),
    ).toBe(403);
    // Nor can the outsider upload into the author's offering.
    expect(
      (
        await outsiderContext.request.post('/api/materials/upload', {
          headers: { origin },
          multipart: {
            offeringId: scope.offering,
            file: {
              name: 'outsider.pdf',
              mimeType: 'application/pdf',
              buffer: cleanBytes,
            },
          },
        })
      ).status(),
    ).toBe(403);

    // A real EICAR payload inside valid PDF framing is rejected by real ClamAV
    // and can never be published: the publish action is refused with a conflict
    // and no download exists for the draft.
    await page.getByLabel('Title').fill('Browser infected material');
    await upload(page, 'browser-infected.pdf', eicarPdf());
    await expect(
      page.getByText(/Upload quarantined and a draft created/),
    ).toBeVisible({ timeout: 60000 });
    const infectedUpload = page.getByRole('article', {
      name: 'Upload browser-infected.pdf',
    });
    await expect(infectedUpload).toContainText(
      /Rejected by the scanner|Scan error|Clean — may be published/,
      { timeout: 180000 },
    );
    await expect(infectedUpload).toContainText('Rejected by the scanner');
    const infectedDraft = managed.getByRole('article', {
      name: 'Managed material Browser infected material',
    });
    await expect(infectedDraft).toContainText('DRAFT');
    await page
      .getByRole('button', {
        name: 'Publish “Browser infected material”',
        exact: true,
      })
      .click();
    await expect(page.locator('#account-feedback[role="alert"]')).toContainText(
      'Change rejected',
      {
        timeout: 30000,
      },
    );
    await expect(infectedDraft).toContainText('DRAFT');
    const infected = await pool.query(
      "SELECT material.id FROM material JOIN private_file file ON file.id = material.file_id WHERE file.original_filename='browser-infected.pdf'",
    );
    const infectedId = infected.rows[0]?.id as string;
    expect(infectedId).toEqual(expect.any(String));
    expect(
      (
        await readerContext.request.get(`/api/materials/${infectedId}/download`)
      ).status(),
    ).toBe(403);
    expect(
      (
        await readerContext.request.get(`/api/materials/${infectedId}`)
      ).status(),
    ).toBe(403);

    // Retirement withdraws the published material immediately for the reader
    // while keeping the row and its audit history.
    await page
      .getByRole('button', {
        name: 'Retire “Browser material week 1”',
        exact: true,
      })
      .click();
    await expect(
      page.getByText('Retired “Browser material week 1”', { exact: false }),
    ).toBeVisible();
    await expect(draft).toContainText('RETIRED');
    await readerPage.reload();
    await expect(readerPage.getByText('Browser material week 1')).toHaveCount(
      0,
    );
    expect(
      (
        await readerContext.request.get(`/api/materials/${materialId}`)
      ).status(),
    ).toBe(403);
    const kept = await pool.query(
      'SELECT status,published_at,retired_at FROM material WHERE id=$1',
      [materialId],
    );
    expect(kept.rows[0].status).toBe('RETIRED');
    expect(kept.rows[0].published_at).toBeInstanceOf(Date);
    expect(kept.rows[0].retired_at).toBeInstanceOf(Date);

    // Withdrawing the enrollment removes reader access on the very next request.
    await pool.query(
      "UPDATE permission_relationship SET revoked_at=clock_timestamp() WHERE person_id=$1 AND offering_id=$2 AND kind='ENROLLMENT'",
      [reader.personId, scope.offering],
    );
    const afterWithdrawal = await readerContext.request.get('/api/materials');
    expect(afterWithdrawal.status()).toBe(200);
    expect((await afterWithdrawal.json()).items).toEqual([]);
  } finally {
    await pool.end();
    await readerContext.close();
    await outsiderContext.close();
  }
});
