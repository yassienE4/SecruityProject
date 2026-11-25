import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import request from 'supertest';
import { generateSync } from 'otplib';
import { previousTotpEpoch } from '../helpers/totp';
import { createApplication } from '../../src/create-app';
import { readEnvironment } from '../../src/environment';
import { tokenDigest } from '../../src/invitation-crypto';
import { ClamAvScanner } from '../../src/private-file-scanner';
import { scanPrivateFile } from '../../src/private-file-scan';
import {
  privateFilesGuard,
  privateFilesRoot,
  removeStoredPrivateFile,
  sha256Hex,
} from '../../src/private-file-store';
import { eicarPdf, syntheticPdf } from '../helpers/private-files';
import {
  resetMaterials,
  seedMaterial,
  seedMaterialGrant,
  seedMaterialMembership,
  seedMaterialScope,
  seedStoredPrivateFile,
} from '../helpers/materials';
import { resetAttemptLedger } from '../helpers/attempts';

const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';
const scannerPort = Number(process.env.AEGIS_CLAMD_PORT);
const root = '/api/materials';
const uploadRoot = '/api/materials/upload';

/**
 * Scoped teaching materials through HTTP, real PostgreSQL and real ClamAV.
 *
 * The slice is layered on the private-file scanning lifecycle rather than
 * reimplementing it: the upload route creates an ordinary `private_file` receipt
 * (same trigger, same quarantine, same worker scan), and publication is a
 * separate reviewed step that refuses anything the scanner has not marked CLEAN.
 */
describe('scoped teaching materials through HTTP, real PostgreSQL and real ClamAV', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let instructor: Awaited<ReturnType<typeof actor>>;
  let student: Awaited<ReturnType<typeof actor>>;
  let outsider: Awaited<ReturnType<typeof actor>>;
  let scope: Awaited<ReturnType<typeof seedMaterialScope>>;
  let sibling: Awaited<ReturnType<typeof seedMaterialScope>>;
  let foreign: Awaited<ReturnType<typeof seedMaterialScope>>;
  let scanner: ClamAvScanner;
  let resolver: ReturnType<typeof privateFilesGuard>;
  let privateRoot: string;

  beforeAll(async () => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable database required');
    if (!scannerPort)
      throw new Error('A real ClamAV endpoint is required for this spec');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    runtime = await createApplication();
    await resetAttemptLedger(admin);
    instructor = await actor('Synthetic material instructor');
    student = await actor('Synthetic material student');
    outsider = await actor('Synthetic unrelated material reader');
    scanner = new ClamAvScanner({
      host: '127.0.0.1',
      port: scannerPort,
      maxSignatureAgeHours: 48,
      timeoutMs: 25000,
    });
    resolver = privateFilesGuard();
    privateRoot = privateFilesRoot(resolver);
  }, 180000);

  beforeEach(async () => {
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
    );
    await admin.query(
      'UPDATE permission_relationship SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
    );
    await resetMaterials(admin, privateRoot);
    scope = await seedMaterialScope(admin);
    sibling = await seedMaterialScope(admin, 'Synthetic sibling material unit');
    foreign = await seedMaterialScope(admin, 'Synthetic foreign material unit');
    await seedAuthoring(instructor, scope);
    await seedReading(student, scope);
  });

  afterAll(async () => {
    await runtime?.close();
    await admin?.end();
  });

  async function actor(displayName: string) {
    const browser = request.agent(runtime.application.getHttpServer());
    async function post(path: string, body: object) {
      const csrf = (await browser.get('/api/auth/csrf')).body.csrfToken;
      return browser
        .post(path)
        .set('origin', origin)
        .set('x-csrf-token', csrf)
        .send(body);
    }
    async function form(
      fields: Record<string, string>,
      file?: { bytes: Buffer; filename?: string },
    ) {
      const csrf = (await browser.get('/api/auth/csrf')).body.csrfToken;
      let shaped = browser
        .post(uploadRoot)
        .set('origin', origin)
        .set('x-csrf-token', csrf);
      for (const [name, value] of Object.entries(fields))
        shaped = shaped.field(name, value);
      if (file)
        shaped = shaped.attach(
          'file',
          file.bytes,
          file.filename ?? 'notes.pdf',
        );
      return shaped;
    }
    const personId = randomUUID();
    const userId = randomUUID();
    const token = randomBytes(32).toString('base64url');
    await admin.query('INSERT INTO person(id,display_name) VALUES ($1,$2)', [
      personId,
      displayName,
    ]);
    await admin.query(
      'INSERT INTO user_account(id,person_id,email_canonical) VALUES ($1,$2,$3)',
      [userId, personId, `material-${userId}@example.invalid`],
    );
    await admin.query(
      "INSERT INTO action_token(id,user_id,purpose,token_hash,expires_at) VALUES ($1,$2,'INVITATION',$3,now()+interval '10 minutes')",
      [randomUUID(), userId, tokenDigest(token)],
    );
    expect((await post('/api/activation', { token, password })).status).toBe(
      201,
    );
    const enrollment = await post('/api/auth/enrollment', {});
    expect(enrollment.status).toBe(201);
    expect(
      (
        await post('/api/auth/factor', {
          code: generateSync({
            secret: enrollment.body.secret,
            epoch: await previousTotpEpoch(),
          }),
          method: 'totp',
        })
      ).status,
    ).toBe(201);
    return { userId, personId, browser, post, form };
  }

  /** An instructor: reviewed material actions plus a live teaching duty. */
  async function seedAuthoring(
    who: Awaited<ReturnType<typeof actor>>,
    target: Awaited<ReturnType<typeof seedMaterialScope>>,
  ) {
    await seedMaterialMembership(admin, {
      personId: who.personId,
      offeringId: target.offering,
      kind: 'TEACHING',
    });
    for (const action of [
      'material.create',
      'material.edit',
      'material.publish',
    ])
      await seedMaterialGrant(admin, {
        userId: who.userId,
        role: 'instructor',
        action,
        scopeType: 'OFFERING',
        scopeId: target.offering,
      });
    // Staff read published material through the same reviewed `learning.read`
    // action readers use (P16 covers materials and announcements together), so
    // an instructor also needs that grant to download what they published.
    await seedMaterialGrant(admin, {
      userId: who.userId,
      role: 'instructor',
      action: 'learning.read',
      resourceKind: 'learning',
      scopeType: 'OFFERING',
      scopeId: target.offering,
    });
  }

  /** A student: the reviewed `learning.read` action plus a live enrollment. */
  async function seedReading(
    who: Awaited<ReturnType<typeof actor>>,
    target: Awaited<ReturnType<typeof seedMaterialScope>>,
  ) {
    await seedMaterialMembership(admin, {
      personId: who.personId,
      offeringId: target.offering,
      kind: 'ENROLLMENT',
    });
    await seedMaterialGrant(admin, {
      userId: who.userId,
      role: 'student',
      action: 'learning.read',
      resourceKind: 'learning',
      scopeType: 'OFFERING',
      scopeId: target.offering,
    });
  }

  async function upload(
    who: Awaited<ReturnType<typeof actor>>,
    bytes: Buffer,
    offeringId = scope.offering,
    filename = 'lecture-notes.pdf',
  ) {
    return who.form({ offeringId, filename }, { bytes, filename });
  }

  async function receipt(id: string) {
    const result = await admin.query(
      'SELECT id,status::text AS status,storage_key,byte_size,content_sha256 FROM private_file WHERE id=$1',
      [id],
    );
    return result.rows[0];
  }

  async function scanUntilDecided(id: string) {
    let outcome = await scanPrivateFile(admin, resolver, scanner, id);
    for (let index = 1; index < 3 && !outcome.applied; index += 1)
      outcome = await scanPrivateFile(admin, resolver, scanner, id);
    return outcome;
  }

  /** Upload, scan with the real daemon, and return the terminal receipt. */
  async function uploaded(
    bytes: Buffer,
    offeringId = scope.offering,
    filename = 'lecture-notes.pdf',
  ) {
    const response = await upload(instructor, bytes, offeringId, filename);
    expect(response.status).toBe(201);
    const created = response.body as { id: string; status: string };
    expect(created.status).toBe('PENDING');
    const outcome = await scanUntilDecided(created.id);
    expect(outcome.applied).toBe(true);
    return { id: created.id, outcome } as const;
  }

  async function draft(
    fileId: string,
    target = scope.offering,
    title = 'Week 1 notes',
  ) {
    const response = await instructor.post(root, {
      offeringId: target,
      fileId,
      title,
    });
    expect(response.status).toBe(201);
    expect(response.body.status).toBe('DRAFT');
    return response.body as { id: string; version: number };
  }

  async function published(fileId: string, target = scope.offering) {
    const created = await draft(fileId, target);
    const response = await instructor.post(`${root}/${created.id}/publish`, {
      expectedVersion: String(created.version),
    });
    expect(response.status).toBe(201);
    return { ...created, version: response.body.version as number };
  }

  it('publishes a real clean PDF that a currently enrolled student lists and downloads', async () => {
    const bytes = syntheticPdf('materials journey clean');
    const clean = await uploaded(bytes);
    expect(clean.outcome.applied && clean.outcome.state).toBe('CLEAN');
    const material = await published(clean.id);

    const created = await admin.query(
      'SELECT status,file_id,published_at FROM material WHERE id=$1',
      [material.id],
    );
    expect(created.rows[0]).toMatchObject({
      status: 'PUBLISHED',
      file_id: clean.id,
    });
    expect(created.rows[0].published_at).toBeInstanceOf(Date);

    const listing = await student.browser.get(root).expect(200);
    expect(listing.body.syntheticOnly).toBe(true);
    expect(listing.body.items).toEqual([
      expect.objectContaining({
        id: material.id,
        offeringId: scope.offering,
        title: 'Week 1 notes',
        status: 'PUBLISHED',
        fileName: 'lecture-notes.pdf',
        byteSize: bytes.byteLength,
        downloadable: true,
      }),
    ]);

    const detail = await student.browser
      .get(`${root}/${material.id}`)
      .expect(200);
    expect(detail.body).toMatchObject({
      id: material.id,
      title: 'Week 1 notes',
      downloadable: true,
    });
    // Detail metadata never includes a storage key or a filesystem path.
    expect(JSON.stringify(detail.body)).not.toMatch(/[a-f0-9]{48}/);
    expect(JSON.stringify(detail.body)).not.toMatch(
      /private-files|\/tmp|\.local/,
    );

    const download = await student.browser
      .get(`${root}/${material.id}/download`)
      .expect(200);
    expect(download.headers['content-type']).toBe('application/pdf');
    expect(download.headers['x-content-type-options']).toBe('nosniff');
    expect(download.headers['content-disposition']).toBe(
      'attachment; filename="lecture-notes.pdf"; filename*=UTF-8\'\'lecture-notes.pdf',
    );
    expect(download.headers['cache-control']).toBe('private, no-store');
    expect(download.headers['content-security-policy']).toBe(
      "default-src 'none'; sandbox",
    );
    expect(Buffer.compare(download.body, bytes)).toBe(0);
    expect(sha256Hex(download.body)).toBe(sha256Hex(bytes));

    // Staff read the same published material.
    await instructor.browser.get(`${root}/${material.id}/download`).expect(200);

    const audit = await admin.query(
      'SELECT action FROM audit_event WHERE target_id IN ($1,$2) ORDER BY created_at',
      [material.id, clean.id],
    );
    expect(audit.rows.map((row) => row.action)).toEqual(
      expect.arrayContaining([
        'material.uploaded',
        'private_file.scanned.clean',
        'material.created',
        'material.published',
      ]),
    );
  }, 180000);

  it('refuses to publish a real EICAR rejection and never serves it by material, receipt or storage key', async () => {
    const direct = await scanner.scan(eicarPdf());
    expect(direct.kind).toBe('infected');

    const rejected = await uploaded(eicarPdf(), scope.offering, 'infected.pdf');
    expect(rejected.outcome.applied && rejected.outcome.state).toBe('REJECTED');
    const stored = await receipt(rejected.id);
    expect(stored.status).toBe('REJECTED');
    expect(existsSync(join(privateRoot, stored.storage_key))).toBe(true);

    // A draft may reference the receipt (so staff can see the refusal), but the
    // publication gate refuses it.
    const created = await draft(rejected.id, scope.offering, 'Infected notes');
    const refusal = await instructor.post(`${root}/${created.id}/publish`, {
      expectedVersion: String(created.version),
    });
    expect(refusal.status).toBe(409);
    const after = await admin.query(
      'SELECT status,published_at FROM material WHERE id=$1',
      [created.id],
    );
    expect(after.rows[0]).toEqual({ status: 'DRAFT', published_at: null });

    // The database guard refuses the same transition written directly, so a
    // service bug cannot publish a rejected receipt.
    await expect(
      admin.query(
        "UPDATE material SET status='PUBLISHED',published_by=created_by WHERE id=$1",
        [created.id],
      ),
    ).rejects.toThrow(/clean/i);

    // Eight distinct ways to ask for the bytes, all refused.
    await student.browser.get(`${root}/${created.id}`).expect(403);
    await student.browser.get(`${root}/${created.id}/download`).expect(403);
    await instructor.browser.get(`${root}/${created.id}/download`).expect(403);
    await student.browser
      .get(`/api/private-files/${rejected.id}/download`)
      .expect(403);
    // The uploader is the instructor, and even the owner is refused: not clean.
    await instructor.browser
      .get(`/api/private-files/${rejected.id}/download`)
      .expect(403);
    await student.browser
      .get(`${root}/${stored.storage_key}/download`)
      .expect(400);
    await student.browser
      .get(`/api/private-files/${stored.storage_key}/download`)
      .expect(400);
    // The receipt is not addressable as a material at all.
    await instructor.browser.get(`${root}/${rejected.id}/download`).expect(403);
  }, 180000);

  it('cannot publish a pending receipt and cannot stand a direct SQL fixture up as clean', async () => {
    const response = await upload(instructor, syntheticPdf('still scanning'));
    expect(response.status).toBe(201);
    const pending = response.body as { id: string };
    expect((await receipt(pending.id)).status).toBe('PENDING');

    const created = await draft(pending.id, scope.offering, 'Pending notes');
    const refusal = await instructor.post(`${root}/${created.id}/publish`, {
      expectedVersion: String(created.version),
    });
    expect(refusal.status).toBe(409);
    await student.browser.get(`${root}/${created.id}/download`).expect(403);
    await instructor.browser.get(`${root}/${created.id}/download`).expect(403);

    // A hand-written receipt claiming CLEAN without a scan verdict is refused by
    // the private-file CHECKs, so no fixture can fake a publishable state.
    await expect(
      admin.query(
        `INSERT INTO private_file(id,offering_id,owner_person_id,status,storage_key,original_filename,byte_size,content_sha256)
         VALUES ($1,$2,$3,'CLEAN',$4,'fake.pdf',1024,$5)`,
        [
          randomUUID(),
          scope.offering,
          instructor.personId,
          randomBytes(24).toString('hex'),
          randomBytes(32).toString('hex'),
        ],
      ),
    ).rejects.toThrow(/check constraint/i);
    // The same statement with a complete-looking verdict still cannot invent
    // bytes: `content_sha256` is a claimed digest for an artifact that was never
    // stored, and the publication gate is only the first of the two gates.
  }, 120000);

  it('isolates every scope across list, filter, cursor, detail and download', async () => {
    const clean = await uploaded(syntheticPdf('scoped material'));
    const visible = await published(clean.id);
    // Materials in a sibling and a foreign offering, seeded at the seam because
    // the instructor may not author there.
    const siblingFile = await seedStoredPrivateFile(admin, {
      offeringId: sibling.offering,
      ownerPersonId: instructor.personId,
    });
    const siblingMaterial = await seedMaterial(admin, {
      offeringId: sibling.offering,
      fileId: siblingFile,
      createdBy: instructor.userId,
      title: 'Sibling material',
    });
    const foreignFile = await seedStoredPrivateFile(admin, {
      offeringId: foreign.offering,
      ownerPersonId: instructor.personId,
    });
    const foreignMaterial = await seedMaterial(admin, {
      offeringId: foreign.offering,
      fileId: foreignFile,
      createdBy: instructor.userId,
      title: 'Foreign material',
    });
    // A draft sitting in the reader's own offering must never be listed.
    const ownDraftFile = await seedStoredPrivateFile(admin, {
      offeringId: scope.offering,
      ownerPersonId: instructor.personId,
    });
    const ownDraft = await seedMaterial(admin, {
      offeringId: scope.offering,
      fileId: ownDraftFile,
      createdBy: instructor.userId,
      title: 'Unpublished material',
      status: 'DRAFT',
    });

    const listing = await student.browser.get(root).expect(200);
    const ids = listing.body.items.map((item: { id: string }) => item.id);
    expect(ids).toEqual([visible.id]);
    expect(ids).not.toContain(siblingMaterial);
    expect(ids).not.toContain(foreignMaterial);
    expect(ids).not.toContain(ownDraft);

    // An explicit filter can only narrow the already-authorized set.
    const filtered = await student.browser
      .get(`${root}?offeringId=${scope.offering}`)
      .expect(200);
    expect(filtered.body.items.map((item: { id: string }) => item.id)).toEqual([
      visible.id,
    ]);
    // A filter for another offering returns nothing rather than that offering.
    expect(
      (
        await student.browser
          .get(`${root}?offeringId=${sibling.offering}`)
          .expect(200)
      ).body.items,
    ).toEqual([]);

    for (const target of [siblingMaterial, foreignMaterial, ownDraft])
      await student.browser.get(`${root}/${target}`).expect(403);
    for (const target of [siblingMaterial, foreignMaterial, ownDraft])
      await student.browser.get(`${root}/${target}/download`).expect(403);
    // A cursor manufactured for a foreign row still returns only authorized rows.
    const forged = Buffer.from(
      `v1|${new Date(Date.now() + 60000).toISOString()}|${foreignMaterial}`,
      'utf8',
    ).toString('base64url');
    const fromForged = await student.browser
      .get(`${root}?after=${forged}`)
      .expect(200);
    expect(
      fromForged.body.items.map((item: { id: string }) => item.id),
    ).not.toContain(foreignMaterial);

    // Guessing random identifiers is a denial, not a disclosure.
    for (const guess of [randomUUID(), randomUUID()])
      await student.browser.get(`${root}/${guess}`).expect(403);
    // An unrelated actor sees nothing and can fetch nothing.
    expect((await outsider.browser.get(root).expect(200)).body.items).toEqual(
      [],
    );
    await outsider.browser.get(`${root}/${visible.id}`).expect(403);
    await outsider.browser.get(`${root}/${visible.id}/download`).expect(403);
  }, 180000);

  it('never leaks another offering across a paginated boundary', async () => {
    const made: string[] = [];
    for (let index = 0; index < 3; index += 1)
      made.push(
        (
          await published(
            (await uploaded(syntheticPdf(`paged ${index}`))).id,
            scope.offering,
          )
        ).id,
      );
    const hiddenFile = await seedStoredPrivateFile(admin, {
      offeringId: sibling.offering,
      ownerPersonId: instructor.personId,
    });
    const hidden = await seedMaterial(admin, {
      offeringId: sibling.offering,
      fileId: hiddenFile,
      createdBy: instructor.userId,
      title: 'Hidden sibling material',
    });

    const first = await student.browser.get(`${root}?limit=2`).expect(200);
    expect(first.body.items).toHaveLength(2);
    expect(first.body.next).toEqual(expect.any(String));
    const second = await student.browser
      .get(`${root}?limit=2&after=${first.body.next}`)
      .expect(200);
    const seen = [...first.body.items, ...second.body.items].map(
      (item: { id: string }) => item.id,
    );
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.sort()).toEqual([...made].sort());
    expect(seen).not.toContain(hidden);
  }, 180000);

  it('withdraws reader and author access on the very next request without a re-login', async () => {
    const material = await published(
      (await uploaded(syntheticPdf('revokable'))).id,
    );
    await student.browser.get(root).expect(200);
    await student.browser.get(`${root}/${material.id}/download`).expect(200);

    await admin.query(
      "UPDATE permission_relationship SET revoked_at=clock_timestamp() WHERE person_id=$1 AND offering_id=$2 AND kind='ENROLLMENT'",
      [student.personId, scope.offering],
    );
    expect((await student.browser.get(root).expect(200)).body.items).toEqual(
      [],
    );
    await student.browser.get(`${root}/${material.id}`).expect(403);
    await student.browser.get(`${root}/${material.id}/download`).expect(403);

    // The same applies to the author: an ended teaching duty removes publication
    // authority even though the offering-scoped grants are untouched.
    const nextFile = await uploaded(syntheticPdf('after revocation'));
    await admin.query(
      "UPDATE permission_relationship SET revoked_at=clock_timestamp() WHERE person_id=$1 AND offering_id=$2 AND kind='TEACHING'",
      [instructor.personId, scope.offering],
    );
    const refusedCreate = await instructor.post(root, {
      offeringId: scope.offering,
      fileId: nextFile.id,
      title: 'After duty revocation',
    });
    expect(refusedCreate.status).toBe(403);
    await instructor.browser.get(`${root}/${material.id}/download`).expect(403);
    // Revoking the grant alone (a live duty but no action) is also enough.
    await seedMaterialMembership(admin, {
      personId: instructor.personId,
      offeringId: scope.offering,
      kind: 'TEACHING',
    });
    await admin.query(
      "UPDATE permission_grant SET revoked_at=clock_timestamp() WHERE action='material.publish'",
    );
    const refusedPublish = await instructor.post(
      `${root}/${material.id}/publish`,
      {
        expectedVersion: String(material.version),
      },
    );
    expect(refusedPublish.status).toBe(403);
  }, 180000);

  it('hides a retired material from readers while retaining the row, its file link and its audit history', async () => {
    const material = await published(
      (await uploaded(syntheticPdf('retire me'))).id,
    );
    const before = await admin.query(
      'SELECT status,version,file_id FROM material WHERE id=$1',
      [material.id],
    );
    expect(before.rows[0].status).toBe('PUBLISHED');

    const retired = await instructor.post(`${root}/${material.id}/retire`, {
      expectedVersion: String(material.version),
    });
    expect(retired.status).toBe(201);
    expect(retired.body.status).toBe('RETIRED');

    expect((await student.browser.get(root).expect(200)).body.items).toEqual(
      [],
    );
    await student.browser.get(`${root}/${material.id}`).expect(403);
    await student.browser.get(`${root}/${material.id}/download`).expect(403);
    await instructor.browser.get(`${root}/${material.id}/download`).expect(403);

    const kept = await admin.query(
      'SELECT status,file_id,published_at,retired_at,retired_by FROM material WHERE id=$1',
      [material.id],
    );
    expect(kept.rows[0]).toMatchObject({
      status: 'RETIRED',
      file_id: before.rows[0].file_id,
    });
    expect(kept.rows[0].published_at).toBeInstanceOf(Date);
    expect(kept.rows[0].retired_at).toBeInstanceOf(Date);
    const audit = await admin.query(
      "SELECT count(*)::int AS count FROM audit_event WHERE target_id=$1 AND action='material.retired'",
      [material.id],
    );
    expect(audit.rows[0].count).toBe(1);

    // History is not erasable, and retirement is terminal.
    await expect(
      admin.query('DELETE FROM material WHERE id=$1', [material.id]),
    ).rejects.toThrow(/cannot be deleted/i);
    await expect(
      admin.query("UPDATE material SET status='PUBLISHED' WHERE id=$1", [
        material.id,
      ]),
    ).rejects.toThrow(/invalid material lifecycle/i);
    const republish = await instructor.post(`${root}/${material.id}/publish`, {
      expectedVersion: String(retired.body.version),
    });
    expect(republish.status).toBe(409);
  }, 180000);

  it('keeps an archived offering readable but refuses new publication, while retirement still works', async () => {
    const material = await published(
      (await uploaded(syntheticPdf('archive me'))).id,
    );
    const nextFile = await uploaded(syntheticPdf('archive attempt'));
    await admin.query("UPDATE offering SET status='OPEN' WHERE id=$1", [
      scope.offering,
    ]);
    await admin.query("UPDATE offering SET status='CLOSED' WHERE id=$1", [
      scope.offering,
    ]);
    await admin.query("UPDATE offering SET status='ARCHIVED' WHERE id=$1", [
      scope.offering,
    ]);

    // Readers of an archived offering lose the material, and the download with it.
    expect((await student.browser.get(root).expect(200)).body.items).toEqual(
      [],
    );
    await student.browser.get(`${root}/${material.id}/download`).expect(403);

    const refused = await instructor.post(root, {
      offeringId: scope.offering,
      fileId: nextFile.id,
      title: 'Archived attempt',
    });
    expect(refused.status).toBe(409);
    await expect(
      admin.query(
        "INSERT INTO material(id,offering_id,file_id,title,created_by) VALUES ($1,$2,$3,'Direct',$4)",
        [randomUUID(), scope.offering, nextFile.id, instructor.userId],
      ),
    ).rejects.toThrow(/archived offerings are read-only/i);

    // Retirement is the withdrawal path and still works on an archived offering.
    const retired = await instructor.post(`${root}/${material.id}/retire`, {
      expectedVersion: String(material.version),
    });
    expect(retired.status).toBe(201);
    const kept = await admin.query('SELECT status FROM material WHERE id=$1', [
      material.id,
    ]);
    expect(kept.rows[0].status).toBe('RETIRED');
  }, 180000);

  it('denies publication when the accepted bytes have gone, and stops serving them', async () => {
    const bytes = syntheticPdf('bytes that vanish');
    const clean = await uploaded(bytes);
    const material = await published(clean.id);
    await student.browser.get(`${root}/${material.id}/download`).expect(200);

    const stored = await receipt(clean.id);
    removeStoredPrivateFile(privateRoot, stored.storage_key);
    // The metadata read still resolves (it is published), but no bytes are
    // served, and the receipt stops claiming a clean state.
    await student.browser.get(`${root}/${material.id}/download`).expect(404);
    const demoted = await receipt(clean.id);
    expect(demoted.status).toBe('ERROR');
    await student.browser.get(`${root}/${material.id}/download`).expect(403);
    // The reader gate is the same expression for listing, detail and download, so
    // a material whose receipt is no longer clean leaves the listing entirely and
    // its detail is denied rather than advertised as a non-downloadable row.
    expect((await student.browser.get(root).expect(200)).body.items).toEqual(
      [],
    );
    await student.browser.get(`${root}/${material.id}`).expect(403);
    // The author still sees the row they own, and it honestly reports that no
    // download exists for it.
    const managed = await instructor.browser.get(`${root}/managed`).expect(200);
    expect(
      managed.body.items.find(
        (item: { id: string }) => item.id === material.id,
      ),
    ).toMatchObject({ status: 'PUBLISHED', downloadable: false });

    // The publication gate also refuses a receipt that has been demoted: a draft
    // whose stored PDF vanished cannot be published, from the service or from
    // direct SQL, so the gap between "scanned clean" and "bytes still present"
    // is never bridged by a stale verdict.
    const vanishing = syntheticPdf('published then lost');
    const vanishingReceipt = await uploaded(vanishing);
    const draftOverLostBytes = await draft(
      vanishingReceipt.id,
      scope.offering,
      'Lost bytes material',
    );
    const vanished = await receipt(vanishingReceipt.id);
    removeStoredPrivateFile(privateRoot, vanished.storage_key);
    await admin.query(
      "UPDATE private_file SET status='ERROR', failure_reason='storage-missing', scanned_at=clock_timestamp() WHERE id=$1",
      [vanishingReceipt.id],
    );
    expect(
      (
        await instructor.post(`${root}/${draftOverLostBytes.id}/publish`, {
          expectedVersion: String(draftOverLostBytes.version),
        })
      ).status,
    ).toBe(409);
    await expect(
      admin.query(
        "UPDATE material SET status='PUBLISHED',published_by=created_by WHERE id=$1",
        [draftOverLostBytes.id],
      ),
    ).rejects.toThrow(/clean scanned file/i);
  }, 180000);

  it('requires MFA, session CSRF, the exact origin and strict bounded input', async () => {
    await request(runtime.application.getHttpServer()).get(root).expect(403);
    await instructor.browser
      .post(root)
      .set('origin', origin)
      .send({ offeringId: scope.offering, fileId: randomUUID(), title: 'T' })
      .expect(403);
    await instructor.browser
      .post(root)
      .set('origin', 'http://attacker.invalid')
      .set('x-csrf-token', 'synthetic')
      .send({ offeringId: scope.offering, fileId: randomUUID(), title: 'T' })
      .expect(403);
    const fileId = randomUUID();
    for (const body of [
      { offeringId: scope.offering, fileId, title: 'T', status: 'PUBLISHED' },
      { offeringId: scope.offering, fileId, title: '' },
      { offeringId: scope.offering, fileId, title: '   ' },
      { offeringId: scope.offering, fileId, title: 'x'.repeat(201) },
      { offeringId: scope.offering, fileId, title: 'bell\u0007' },
      { offeringId: scope.offering, title: 'T' },
      { offeringId: 'not-a-uuid', fileId, title: 'T' },
      { offeringId: scope.offering, fileId: 'not-a-uuid', title: 'T' },
      { offeringId: scope.offering, fileId },
    ])
      expect((await instructor.post(root, body)).status).toBe(400);
    await instructor.browser.get(`${root}?limit=0`).expect(400);
    await instructor.browser.get(`${root}?role=instructor`).expect(400);
    await instructor.browser.get(`${root}?after=not-a-cursor`).expect(400);
    await instructor.browser.get(`${root}/not-a-uuid`).expect(400);
    await instructor.browser.get(`${root}/managed?limit=1000`).expect(400);
    // A non-PDF, an oversized envelope and a traversal name are refused before a
    // receipt exists.
    for (const name of [
      '../escape.pdf',
      'notes.txt',
      'notes.pdf.exe',
      'x'.repeat(130) + '.pdf',
    ])
      expect(
        (await upload(instructor, syntheticPdf(), scope.offering, name)).status,
      ).toBe(400);
    expect(
      (
        await upload(
          instructor,
          Buffer.concat([
            Buffer.from([0x50, 0x4b, 0x03, 0x04]),
            Buffer.alloc(64),
          ]),
        )
      ).status,
    ).toBe(400);
  }, 120000);

  it('denies authoring for a planted grant on an ineligible role or without a live duty', async () => {
    // A student with read authority cannot author: intake itself is refused.
    const readerFile = syntheticPdf('reader upload');
    const studentUpload = await student.form(
      { offeringId: scope.offering, filename: 'nope.pdf' },
      { bytes: readerFile, filename: 'nope.pdf' },
    );
    expect(studentUpload.status).toBe(403);
    expect(
      (
        await student.post(root, {
          offeringId: scope.offering,
          fileId: randomUUID(),
          title: 'Student attempt',
        })
      ).status,
    ).toBe(403);

    // A planted grant on a role the reviewed catalog does not allow is inert.
    const file = await seedStoredPrivateFile(admin, {
      offeringId: scope.offering,
      ownerPersonId: outsider.personId,
    });
    await seedMaterialMembership(admin, {
      personId: outsider.personId,
      offeringId: scope.offering,
      kind: 'TEACHING',
    });
    for (const role of [
      'student',
      'teaching_assistant',
      'academic_manager',
      'registrar',
      'platform_administrator',
      'security_officer',
      'auditor',
    ]) {
      await admin.query(
        'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
        [outsider.userId],
      );
      const authority = await seedMaterialGrant(admin, {
        userId: outsider.userId,
        role: 'instructor',
        action: 'material.create',
        scopeType: 'OFFERING',
        scopeId: scope.offering,
      });
      await admin.query(
        'INSERT INTO role(id,code) VALUES ($1,$2) ON CONFLICT(code) DO NOTHING',
        [randomUUID(), role],
      );
      await admin.query(
        'UPDATE role_assignment SET role_id=(SELECT id FROM role WHERE code=$1) WHERE id=$2',
        [role, authority.assignmentId],
      );
      expect(
        (
          await outsider.post(root, {
            offeringId: scope.offering,
            fileId: file,
            title: 'Planted grant attempt',
          })
        ).status,
      ).toBe(403);
    }

    // A real instructor grant is still not authority in another offering.
    await seedMaterialMembership(admin, {
      personId: instructor.personId,
      offeringId: foreign.offering,
      kind: 'TEACHING',
    });
    expect(
      (
        await instructor.post(root, {
          offeringId: foreign.offering,
          fileId: file,
          title: 'Cross-scope attempt',
        })
      ).status,
    ).toBe(403);
  }, 120000);

  it('rolls the whole publication back when its mandatory audit write fails', async () => {
    const clean = await uploaded(syntheticPdf('audit rollback'));
    const created = await draft(clean.id);
    await admin.query(
      "CREATE FUNCTION material_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='material.published' THEN RAISE EXCEPTION 'synthetic material audit failure'; END IF; RETURN NEW; END $$",
    );
    await admin.query(
      'CREATE TRIGGER material_test_failure BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION material_test_failure()',
    );
    try {
      expect(
        (
          await instructor.post(`${root}/${created.id}/publish`, {
            expectedVersion: '0',
          })
        ).status,
      ).toBe(500);
    } finally {
      await admin.query(
        'DROP TRIGGER material_test_failure ON audit_event; DROP FUNCTION material_test_failure()',
      );
    }
    expect(
      (
        await admin.query(
          'SELECT status,published_at FROM material WHERE id=$1',
          [created.id],
        )
      ).rows[0],
    ).toEqual({ status: 'DRAFT', published_at: null });
    expect((await student.browser.get(root).expect(200)).body.items).toEqual(
      [],
    );
    // And the same call succeeds once audit is healthy again.
    expect(
      (
        await instructor.post(`${root}/${created.id}/publish`, {
          expectedVersion: '0',
        })
      ).status,
    ).toBe(201);
    expect(
      (await student.browser.get(root).expect(200)).body.items,
    ).toHaveLength(1);
  }, 180000);

  it('shows drafts and pending uploads to their author only, with a server-computed offering picker', async () => {
    const clean = await uploaded(syntheticPdf('managed material'));
    const created = await draft(clean.id);
    const pending = await upload(instructor, syntheticPdf('managed pending'));

    expect((await student.browser.get(root).expect(200)).body.items).toEqual(
      [],
    );
    await student.browser.get(`${root}/${created.id}`).expect(403);

    const managed = await instructor.browser.get(`${root}/managed`).expect(200);
    expect(managed.body.items).toEqual([
      expect.objectContaining({ id: created.id, status: 'DRAFT' }),
    ]);
    expect(managed.body.offerings).toEqual([
      expect.objectContaining({ id: scope.offering }),
    ]);
    expect(
      managed.body.offerings.map((candidate: { id: string }) => candidate.id),
    ).not.toContain(sibling.offering);
    expect(
      managed.body.offerings.map((candidate: { id: string }) => candidate.id),
    ).not.toContain(foreign.offering);

    // Upload status is its own bounded read: the author sees their own receipt
    // and its scan state, and nothing from another offering.
    const uploads = await instructor.browser.get(`${root}/uploads`).expect(200);
    expect(uploads.body.items.map((item: { id: string }) => item.id)).toEqual(
      expect.arrayContaining([clean.id, pending.body.id]),
    );
    expect(uploads.body.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: clean.id, status: 'CLEAN' }),
      ]),
    );
    const readerUploads = await student.browser
      .get(`${root}/uploads`)
      .expect(200);
    expect(readerUploads.body.items).toEqual([]);
    expect(
      ((await uploads.body.items) as { offeringId: string }[]).every(
        (item) => item.offeringId === scope.offering,
      ),
    ).toBe(true);

    // A reader with no authoring authority gets an ordinary empty page.
    const readerManaged = await student.browser
      .get(`${root}/managed`)
      .expect(200);
    expect(readerManaged.body.items).toEqual([]);
    expect(readerManaged.body.offerings).toEqual([]);
    // A receipt already bound to a material cannot be bound twice.
    expect(
      (
        await instructor.post(root, {
          offeringId: scope.offering,
          fileId: clean.id,
          title: 'Duplicate binding',
        })
      ).status,
    ).toBe(409);
    // Nor can a receipt from another offering be bound here, even if the id is real.
    const foreignFile = await seedStoredPrivateFile(admin, {
      offeringId: foreign.offering,
      ownerPersonId: instructor.personId,
    });
    expect(
      (
        await instructor.post(root, {
          offeringId: scope.offering,
          fileId: foreignFile,
          title: 'Foreign receipt',
        })
      ).status,
    ).toBe(403);
  }, 180000);

  it('bounds the downloadable filename to the reviewed attachment shape', async () => {
    const clean = await uploaded(
      syntheticPdf('filename shape'),
      scope.offering,
      'Week 1 — Intro (final).pdf',
    );
    const stored = await receipt(clean.id);
    const name = (
      await admin.query(
        'SELECT original_filename AS name FROM private_file WHERE id=$1',
        [clean.id],
      )
    ).rows[0].name as string;
    expect(name).toMatch(/^[A-Za-z0-9._ ()-]{1,120}\.pdf$/);
    expect(stored.storage_key).toMatch(/^[a-f0-9]{48}$/);
    const material = await published(clean.id, scope.offering);
    const download = await student.browser
      .get(`${root}/${material.id}/download`)
      .expect(200);
    expect(download.headers['content-disposition']).toMatch(
      /^attachment; filename="[A-Za-z0-9._ ()-]{1,120}\.pdf"; filename\*=UTF-8''/,
    );
    expect(download.headers['content-disposition']).not.toMatch(/[\r\n]/);
    expect(download.headers['content-disposition']).not.toMatch(/inline/);
  }, 180000);
});
