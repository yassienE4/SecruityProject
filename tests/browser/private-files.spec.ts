import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  eicarPdf,
  seedPrivateFileGrant,
  seedPrivateFileScope,
  seedRelationship,
  syntheticPdf,
} from '../../apps/api/test/helpers/private-files';
import { resetAttemptLedger } from '../../apps/api/test/helpers/attempts';
import { previousTotpStep } from './totp-step';

const apiRequire = createRequire(resolve('apps/api/package.json'));
const { Pool } = apiRequire('pg');
const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';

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

test('a student sees a real PDF move from pending to clean and can download only then', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(300000);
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
      [userId, personId, `private-file-${userId}@example.invalid`],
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
   * The upload route is multipart, so it needs a real form body with the CSRF
   * token; the JSON helper above cannot express a file part.
   */
  async function uploadPdf(
    actor: BrowserContext,
    offeringId: string,
    filename: string,
    bytes: Buffer,
  ) {
    const csrf = await actor.request.get('/api/auth/csrf');
    return actor.request.post('/api/private-files', {
      headers: {
        origin,
        'x-csrf-token': (await csrf.json()).csrfToken,
      },
      multipart: {
        offeringId,
        file: { name: filename, mimeType: 'application/pdf', buffer: bytes },
      },
    });
  }

  /** Wait for the worker's real scan to settle the visible state. */
  async function terminal(page: Page, filename: string) {
    const article = page.getByRole('article', {
      name: `Private file ${filename}`,
    });
    await expect(article).toBeVisible();
    await expect(article).toContainText(
      /Clean — downloadable|Rejected by the scanner|Scan error/,
      { timeout: 180000 },
    );
    return article;
  }

  try {
    // The browser suite shares one database and one loopback address with the
    // activation throttle ledger, so clear it before creating actors.
    await resetAttemptLedger(pool);
    const student = await enrolled(context, 'Synthetic uploading student');
    const stranger = await enrolled(outsider, 'Synthetic unrelated student');
    const scope = await seedPrivateFileScope(pool);
    const foreign = await seedPrivateFileScope(pool);
    await seedRelationship(pool, {
      personId: student.personId,
      offeringId: scope.offering,
      kind: 'ENROLLMENT',
    });
    for (const action of ['attempt.upload', 'submission.download'])
      await seedPrivateFileGrant(pool, {
        userId: student.userId,
        role: 'student',
        action,
        offeringId: scope.offering,
        organizationId: scope.organization,
      });

    await page.goto('/private-files');
    await expect(
      page.getByRole('heading', {
        name: 'Private PDF submission and scanning',
        exact: true,
      }),
    ).toBeVisible();

    // The offering picker is computed server-side from the live enrolment, so
    // the stranger's offering is never offered.
    const offering = page.getByLabel('Offering');
    await expect(offering).toBeVisible();
    await expect(
      offering.locator(`option[value="${scope.offering}"]`),
    ).toHaveCount(1);
    await expect(
      offering.locator(`option[value="${foreign.offering}"]`),
    ).toHaveCount(0);

    const cleanName = 'browser-clean-submission.pdf';
    await page.getByLabel('PDF file').setInputFiles({
      name: cleanName,
      mimeType: 'application/pdf',
      buffer: syntheticPdf('browser journey clean'),
    });
    await page.getByRole('button', { name: 'Upload and queue a scan' }).click();
    // A receipt appears while the scan is still pending; the success message is
    // explicit that pending is not downloadable.
    await expect(
      page.getByText(/accepted and quarantined.*not downloadable/s),
    ).toBeVisible();
    const cleanArticle = await terminal(page, cleanName);
    await expect(cleanArticle).toContainText('Clean — downloadable');
    const link = cleanArticle.getByRole('link', {
      name: `Download ${cleanName}`,
    });
    await expect(link).toHaveAttribute(
      'href',
      /\/api\/private-files\/[0-9a-f-]{36}\/download$/,
    );

    // The download is a real backend attachment, through the Next proxy.
    const fileId = (await link.getAttribute('href'))!.split('/')[3]!;
    const download = await context.request.get(
      `/api/private-files/${fileId}/download`,
    );
    expect(download.status()).toBe(200);
    expect(download.headers()['content-type']).toBe('application/pdf');
    expect(download.headers()['x-content-type-options']).toBe('nosniff');
    expect(download.headers()['content-disposition']).toMatch(
      /^attachment; filename="browser-clean-submission\.pdf"/,
    );
    expect(
      Buffer.compare(
        Buffer.from(await download.body()),
        syntheticPdf('browser journey clean'),
      ),
    ).toBe(0);

    // A real EICAR payload inside valid PDF framing is rejected by real ClamAV,
    // and the UI offers no download at all.
    const infectedName = 'browser-infected-submission.pdf';
    await page.getByLabel('PDF file').setInputFiles({
      name: infectedName,
      mimeType: 'application/pdf',
      buffer: eicarPdf(),
    });
    await page.getByRole('button', { name: 'Upload and queue a scan' }).click();
    await expect(
      page.getByText(/accepted and quarantined.*not downloadable/s),
    ).toBeVisible();
    const infectedArticle = await terminal(page, infectedName);
    await expect(infectedArticle).toContainText(
      'Rejected by the scanner — never downloadable',
    );
    await expect(infectedArticle.getByRole('link')).toHaveCount(0);

    const rejected = await context.request.get('/api/private-files?limit=20');
    const listed = await rejected.json();
    const infectedId = listed.items.find(
      (item: { originalFilename: string }) =>
        item.originalFilename === infectedName,
    ).id;
    expect(
      (
        await context.request.get(`/api/private-files/${infectedId}/download`)
      ).status(),
    ).toBe(403);

    // An unrelated student gets an ordinary empty listing rather than a denial
    // oracle: no foreign receipt, filename or offering is disclosed, and the
    // download is refused by the backend rather than merely hidden in the page.
    const strangerPage = await outsider.newPage();
    await strangerPage.goto('/private-files');
    await expect(
      strangerPage.getByRole('heading', { name: 'Your receipts', exact: true }),
    ).toBeVisible();
    await expect(
      strangerPage.getByText('No visible receipts yet.', { exact: true }),
    ).toBeVisible();
    await expect(strangerPage.getByText(cleanName)).toHaveCount(0);
    await expect(strangerPage.getByText(infectedName)).toHaveCount(0);
    await expect(
      strangerPage.getByRole('link', { name: /Download/ }),
    ).toHaveCount(0);
    const strangerListing = await outsider.request.get('/api/private-files');
    expect(strangerListing.status()).toBe(200);
    expect((await strangerListing.json()).items).toEqual([]);
    // The owner's own download still works, so the stranger's denial is about
    // authority and not a broken file.
    expect(
      (
        await outsider.request.get(`/api/private-files/${fileId}/download`)
      ).status(),
    ).toBe(403);
    expect(
      (
        await context.request.get(`/api/private-files/${fileId}/download`)
      ).status(),
    ).toBe(200);

    // Direct cross-scope upload is refused even though the identifier is real.
    expect(
      (
        await uploadPdf(
          context,
          foreign.offering,
          'foreign.pdf',
          syntheticPdf(),
        )
      ).status(),
    ).toBe(403);
  } finally {
    await pool.end();
    await outsider.close();
  }
});
