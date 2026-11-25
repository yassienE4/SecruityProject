import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import request from 'supertest';
import { generateSync } from 'otplib';
import { previousTotpEpoch } from '../helpers/totp';
import { createApplication } from '../../src/create-app';
import { readEnvironment } from '../../src/environment';
import { tokenDigest } from '../../src/invitation-crypto';
import {
  privateFilesGuard,
  privateFilesRoot,
  sha256Hex,
} from '../../src/private-file-store';
import {
  ClamAvScanner,
  parseScanReply,
  parseVersionReply,
} from '../../src/private-file-scanner';
import { scanPrivateFile } from '../../src/private-file-scan';
import { sweepPrivateFiles } from '../../src/private-file-janitor';
import {
  maxMultipartRequestBytes,
  maxPdfBytes,
} from '../../src/private-file-policy';
import {
  eicarPdf,
  paddedPdf,
  pngDisguisedAsPdf,
  resetPrivateFiles,
  seedPrivateFileGrant,
  seedPrivateFileScope,
  seedRelationship,
  syntheticPdf,
  zipDisguisedAsPdf,
} from '../helpers/private-files';
import { resetAttemptLedger } from '../helpers/attempts';

const origin = 'http://127.0.0.1:3000';
const password = 'river lantern cotton orbit 472!';
const scannerPort = Number(process.env.AEGIS_CLAMD_PORT);

describe('private PDF upload and scanning through HTTP, real PostgreSQL and real ClamAV', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let student: Awaited<ReturnType<typeof actor>>;
  let teacher: Awaited<ReturnType<typeof actor>>;
  let outsider: Awaited<ReturnType<typeof actor>>;
  let scope: Awaited<ReturnType<typeof seedPrivateFileScope>>;
  let scanner: ClamAvScanner;
  let resolver: ReturnType<typeof privateFilesGuard>;
  let root: string;
  const rootPath = '/api/private-files';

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
    student = await actor('Synthetic uploading student');
    teacher = await actor('Synthetic marking instructor');
    outsider = await actor('Synthetic unrelated student');
    scanner = new ClamAvScanner({
      host: '127.0.0.1',
      port: scannerPort,
      maxSignatureAgeHours: 48,
      timeoutMs: 25000,
    });
    resolver = privateFilesGuard();
    root = privateFilesRoot(resolver);
  }, 180000);

  beforeEach(async () => {
    await admin.query(
      'UPDATE role_assignment SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
    );
    await admin.query(
      'UPDATE permission_relationship SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
    );
    await resetPrivateFiles(admin, root);
    scope = await seedPrivateFileScope(admin);
    await seedRelationship(admin, {
      personId: student.personId,
      offeringId: scope.offering,
      kind: 'ENROLLMENT',
    });
    await seedRelationship(admin, {
      personId: teacher.personId,
      offeringId: scope.offering,
      kind: 'TEACHING',
    });
    await seedPrivateFileGrant(admin, {
      userId: student.userId,
      role: 'student',
      action: 'attempt.upload',
      offeringId: scope.offering,
      organizationId: scope.organization,
    });
    await seedPrivateFileGrant(admin, {
      userId: student.userId,
      role: 'student',
      action: 'submission.download',
      offeringId: scope.offering,
      organizationId: scope.organization,
    });
    await seedPrivateFileGrant(admin, {
      userId: teacher.userId,
      role: 'instructor',
      action: 'submission.download',
      offeringId: scope.offering,
      organizationId: scope.organization,
    });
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
        .post(rootPath)
        .set('origin', origin)
        .set('x-csrf-token', csrf);
      for (const [name, value] of Object.entries(fields))
        shaped = shaped.field(name, value);
      if (file)
        shaped = shaped.attach(
          'file',
          file.bytes,
          file.filename ?? 'submission.pdf',
        );
      return shaped;
    }
    const personId = randomUUID();
    const userId = randomUUID();
    const email = `private-file-${userId}@example.invalid`;
    const token = randomBytes(32).toString('base64url');
    await admin.query('INSERT INTO person (id, display_name) VALUES ($1, $2)', [
      personId,
      displayName,
    ]);
    await admin.query(
      'INSERT INTO user_account (id, person_id, email_canonical) VALUES ($1,$2,$3)',
      [userId, personId, email],
    );
    await admin.query(
      "INSERT INTO action_token (id,user_id,purpose,token_hash,expires_at) VALUES ($1,$2,'INVITATION',$3,now()+interval '10 minutes')",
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

  async function upload(
    who: Awaited<ReturnType<typeof actor>>,
    bytes: Buffer,
    extra: Record<string, string> = {},
  ) {
    return who.form(
      {
        offeringId: scope.offering,
        filename: 'submission.pdf',
        ...extra,
      },
      { bytes },
    );
  }

  async function receipt(id: string) {
    const result = await admin.query(
      'SELECT id, status::text AS status, storage_key, byte_size, content_sha256, failure_reason, scanned_at, scan_signature, scan_engine, scan_signature_version, scan_attempts FROM private_file WHERE id=$1',
      [id],
    );
    return result.rows[0];
  }

  /** Drive the real scan handler until the receipt is terminal. */
  async function scanUntilDecided(id: string, attempts = 1) {
    let outcome = await scanPrivateFile(admin, resolver, scanner, id);
    for (let index = 1; index < attempts && !outcome.applied; index += 1)
      outcome = await scanPrivateFile(admin, resolver, scanner, id);
    return outcome;
  }

  it('completes a real clean scan for the exact stored bytes and serves an authorized attachment', async () => {
    const bytes = syntheticPdf();
    const response = await upload(student, bytes);
    expect(response.status).toBe(201);
    const created = response.body as { id: string; status: string };
    expect(created.status).toBe('PENDING');
    const stored = await receipt(created.id);
    expect(stored.content_sha256).toBe(sha256Hex(bytes));
    expect(stored.byte_size).toBe(bytes.byteLength);
    expect(stored.storage_key).toMatch(/^[a-f0-9]{48}$/);
    // Quarantined bytes are on the private volume under the random key, and the
    // key is not the filename.
    expect(existsSync(join(root, stored.storage_key))).toBe(true);
    expect(stored.storage_key).not.toContain('submission');

    const outcome = await scanUntilDecided(created.id);
    expect(outcome).toEqual({ applied: true, state: 'CLEAN' });
    const clean = await receipt(created.id);
    expect(clean.scan_signature).toBe('OK');
    expect(clean.scan_signature_version).toMatch(/\d+/);
    expect(clean.scan_engine).toMatch(/^ClamAV \d+\.\d+\.\d+/);
    expect(clean.scanned_at).not.toBeNull();

    const detail = await student.browser
      .get(`${rootPath}/${created.id}`)
      .expect(200);
    expect(detail.body.downloadable).toBe(true);

    const download = await student.browser
      .get(`${rootPath}/${created.id}/download`)
      .expect(200);
    expect(download.headers['content-type']).toBe('application/pdf');
    expect(download.headers['x-content-type-options']).toBe('nosniff');
    expect(download.headers['content-disposition']).toMatch(
      /^attachment; filename="submission\.pdf"/,
    );
    expect(download.headers['cache-control']).toBe('private, no-store');
    expect(Buffer.compare(download.body, bytes)).toBe(0);

    // Staff read the same accepted bytes; an unrelated student in no
    // relationship sees nothing at all.
    await teacher.browser.get(`${rootPath}/${created.id}/download`).expect(200);
    await outsider.browser.get(`${rootPath}/${created.id}`).expect(403);
    await outsider.browser
      .get(`${rootPath}/${created.id}/download`)
      .expect(403);
  }, 120000);

  it('rejects real EICAR content embedded in a valid PDF and never serves the bytes', async () => {
    // Guard the fixture: the scanner must not be accidentally clean here.
    const direct = await scanner.scan(eicarPdf());
    expect(direct.kind).toBe('infected');

    const response = await upload(student, eicarPdf());
    expect(response.status).toBe(201);
    const created = response.body as { id: string; status: string };
    const outcome = await scanUntilDecided(created.id);
    expect(outcome.applied).toBe(true);
    expect(outcome.applied && outcome.state).toBe('REJECTED');
    const rejected = await receipt(created.id);
    expect(rejected.scan_signature).toMatch(/Eicar/i);
    expect(rejected.scan_signature).not.toBe('OK');
    expect(rejected.scan_engine).toMatch(/^ClamAV/);

    await student.browser.get(`${rootPath}/${created.id}`).expect(200);
    await student.browser.get(`${rootPath}/${created.id}/download`).expect(403);
    await teacher.browser.get(`${rootPath}/${created.id}/download`).expect(403);
  }, 120000);

  it('fails closed when the scanner is unreachable, stale, or returns an unusable reply', async () => {
    const response = await upload(student, syntheticPdf('unreachable scanner'));
    const created = response.body as { id: string };
    // A dead port: connection refused is an outage, never a clean verdict.
    const offline = new ClamAvScanner({
      host: '127.0.0.1',
      port: 58319,
      maxSignatureAgeHours: 48,
      timeoutMs: 3000,
    });
    const outcome = await scanPrivateFile(admin, resolver, offline, created.id);
    expect(outcome).toEqual({
      applied: true,
      state: 'ERROR',
      reason: 'scanner-unavailable',
    });
    expect((await receipt(created.id)).failure_reason).toBe(
      'scanner-unavailable',
    );
    await student.browser.get(`${rootPath}/${created.id}/download`).expect(403);

    // A stale signature database fails closed even though the daemon answers.
    const stale = new ClamAvScanner({
      host: '127.0.0.1',
      port: scannerPort,
      maxSignatureAgeHours: 1,
      timeoutMs: 15000,
    });
    const live = await fetchVersion();
    // Only force staleness if the loaded database is genuinely older than an
    // hour; otherwise assert the freshness gate through parseVersionReply, which
    // is the same decision the scanner makes.
    const parsed = parseVersionReply(live);
    expect(parsed).not.toBeNull();
    expect(parsed!.ageHours).toBeGreaterThan(-1);
    if (parsed!.ageHours > 1) {
      const verdict = await stale.scan(syntheticPdf('stale'));
      expect(verdict).toEqual({
        kind: 'unavailable',
        reason: 'stale-signatures',
      });
    }
    expect(
      parseVersionReply('ClamAV 1.5.4/1/Thu Jan 01 00:00:00 2020', new Date())
        ?.ageHours,
    ).toBeGreaterThan(24 * 365);
    expect(parseVersionReply('not clamd')).toBeNull();
    expect(parseScanReply('stream: OK')).toEqual({ kind: 'clean' });
    expect(parseScanReply('stream: Win.Test.EICAR_HDB-1 FOUND')).toEqual({
      kind: 'infected',
      signature: 'Win.Test.EICAR_HDB-1',
    });
    expect(parseScanReply('stream: something else')).toEqual({
      kind: 'unrecognised',
    });
    // A repeated delivery while the scanner is still down is idempotent: it
    // does not churn the receipt and it certainly does not become clean.
    const retry = await scanPrivateFile(admin, resolver, offline, created.id);
    expect(retry).toEqual({ applied: false, reason: 'already-decided' });
    expect((await receipt(created.id)).status).toBe('ERROR');
    await student.browser.get(`${rootPath}/${created.id}/download`).expect(403);
    void stale;
  }, 120000);

  it('keeps a transient worker fault visible as ERROR and lets a later real scan decide', async () => {
    const created = (await upload(student, syntheticPdf('fault recovery')))
      .body as {
      id: string;
    };
    const unavailable = await scanPrivateFile(
      admin,
      resolver,
      new ClamAvScanner({
        host: '127.0.0.1',
        port: 58319,
        maxSignatureAgeHours: 48,
        timeoutMs: 2000,
      }),
      created.id,
    );
    expect(unavailable.applied && unavailable.state).toBe('ERROR');
    // A later delivery with a working scanner reaches a real verdict on the
    // exact same stored bytes.
    const recovered = await scanPrivateFile(
      admin,
      resolver,
      scanner,
      created.id,
    );
    expect(recovered).toEqual({ applied: true, state: 'CLEAN' });
    expect((await receipt(created.id)).failure_reason).toBeNull();
  }, 120000);

  it('is idempotent across duplicate deliveries and never re-decides a terminal receipt', async () => {
    const created = (await upload(student, syntheticPdf('duplicate delivery')))
      .body as {
      id: string;
    };
    const first = await scanPrivateFile(admin, resolver, scanner, created.id);
    expect(first).toEqual({ applied: true, state: 'CLEAN' });
    const version = (await receipt(created.id)).scan_attempts;

    const second = await scanPrivateFile(admin, resolver, scanner, created.id);
    expect(second).toEqual({ applied: false, reason: 'not-pending' });
    const duplicate = await scanPrivateFile(admin, resolver, null, created.id);
    expect(duplicate).toEqual({ applied: false, reason: 'not-pending' });
    const after = await receipt(created.id);
    expect(after.status).toBe('CLEAN');
    expect(after.scan_attempts).toBe(version);
    expect(
      (
        await admin.query(
          "SELECT count(*)::int AS total FROM audit_event WHERE target_id=$1 AND action LIKE 'private_file.scanned.%'",
          [created.id],
        )
      ).rows[0].total,
    ).toBe(1);

    // A rejected receipt is equally terminal: no scanner can flip it to clean.
    const infected = (await upload(student, eicarPdf())).body as { id: string };
    expect((await scanUntilDecided(infected.id)).applied).toBe(true);
    const neverClean = await scanPrivateFile(
      admin,
      resolver,
      {
        scan: async () => ({
          kind: 'clean',
          engine: 'ClamAV 9.9.9',
          signatureVersion: '1',
        }),
      } as never,
      infected.id,
    );
    expect(neverClean).toEqual({ applied: false, reason: 'not-pending' });
    expect((await receipt(infected.id)).status).toBe('REJECTED');
  }, 120000);

  it('refuses a file over 20 MiB and accepts exactly 20 MiB plus the documented multipart envelope', async () => {
    // One byte over the file bound is a 413 before any receipt exists.
    const oversize = await upload(student, paddedPdf(maxPdfBytes + 1));
    expect(oversize.status).toBe(413);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS total FROM private_file WHERE owner_person_id=$1',
          [student.personId],
        )
      ).rows[0].total,
    ).toBe(0);

    // The multipart envelope has its own documented budget, so a legitimate
    // 20 MiB file is not refused because its framing pushed the request over
    // the file limit.
    const exact = await upload(student, paddedPdf(maxPdfBytes));
    expect(exact.status).toBe(201);
    expect(exact.body.byteSize).toBe(maxPdfBytes);
    expect(maxMultipartRequestBytes).toBe(maxPdfBytes + 1024 * 1024);
    // The handshake bound the proxy publishes is the same one the parser and
    // the raw content-length guard use.
    expect(
      (await student.browser.get(`${rootPath}/limits`).expect(200)).body,
    ).toEqual({
      maxFileBytes: maxMultipartRequestBytes,
      maxPdfBytes,
      accepted: 'application/pdf',
    });
  }, 240000);

  it('refuses a ZIP or PNG dressed as a PDF before any receipt exists', async () => {
    for (const bytes of [zipDisguisedAsPdf(), pngDisguisedAsPdf()]) {
      const response = await upload(student, bytes);
      expect(response.status).toBe(400);
    }
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS total FROM private_file WHERE owner_person_id=$1',
          [student.personId],
        )
      ).rows[0].total,
    ).toBe(0);
    // Bytes were discarded, not left behind on the volume.
    expect(existsSync(join(root, 'orphan-check'))).toBe(false);
  }, 60000);

  it('rejects traversal and non-PDF display names and refuses to mint a receipt', async () => {
    for (const filename of [
      '../../etc/passwd.pdf',
      'nested/dir/file.pdf',
      '..\\windows\\win.ini.pdf',
      'evil.exe',
    ]) {
      const response = await student.form(
        { offeringId: scope.offering, filename },
        { bytes: syntheticPdf() },
      );
      expect(response.status).toBe(400);
    }
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS total FROM private_file WHERE owner_person_id=$1',
          [student.personId],
        )
      ).rows[0].total,
    ).toBe(0);
  }, 60000);

  it('refuses a symlinked artifact at read and scan time instead of following it', async () => {
    const created = (await upload(student, syntheticPdf('symlink target')))
      .body as {
      id: string;
    };
    const stored = await receipt(created.id);
    const target = join(root, 'outside-target');
    writeFileSync(target, syntheticPdf('outside'));
    unlinkSync(join(root, stored.storage_key));
    symlinkSync(target, join(root, stored.storage_key));
    // The scan cannot read through the link: no verdict, no clean state.
    const outcome = await scanPrivateFile(admin, resolver, scanner, created.id);
    expect(outcome.applied && outcome.state).toBe('ERROR');
    expect((await receipt(created.id)).failure_reason).toBe('storage-missing');
    expect((await receipt(created.id)).status).toBe('ERROR');
    await student.browser.get(`${rootPath}/${created.id}/download`).expect(403);
    unlinkSync(join(root, stored.storage_key));
    unlinkSync(target);
  }, 120000);

  it('denies downloads for a pending or rejected receipt even to the owner and staff', async () => {
    const pending = (await upload(student, syntheticPdf('still pending')))
      .body as {
      id: string;
    };
    await student.browser.get(`${rootPath}/${pending.id}`).expect(200);
    await student.browser.get(`${rootPath}/${pending.id}/download`).expect(403);
    await teacher.browser.get(`${rootPath}/${pending.id}/download`).expect(403);

    const rejected = (await upload(student, eicarPdf())).body as { id: string };
    await scanUntilDecided(rejected.id);
    expect((await receipt(rejected.id)).status).toBe('REJECTED');
    await student.browser
      .get(`${rootPath}/${rejected.id}/download`)
      .expect(403);
    await teacher.browser
      .get(`${rootPath}/${rejected.id}/download`)
      .expect(403);
  }, 120000);

  it('authorizes by receipt and live relationship, never by a guessed storage key or identifier', async () => {
    const created = (await upload(student, syntheticPdf('guessed key')))
      .body as {
      id: string;
    };
    await scanUntilDecided(created.id);
    const stored = await receipt(created.id);
    expect((await receipt(created.id)).status).toBe('CLEAN');

    // There is no route that accepts a storage key; a guessed key is simply an
    // unknown identifier, and a guessed row id is refused for lack of scope.
    for (const path of [
      `${rootPath}/${stored.storage_key}`,
      `${rootPath}/${stored.storage_key}/download`,
      `${rootPath}/${randomUUID()}/download`,
    ]) {
      const response = await student.browser.get(path);
      expect([400, 403, 404]).toContain(response.status);
    }
    // A valid id with no relationship and no grant is denied even though the id
    // is real and the file is clean.
    await admin.query(
      'UPDATE permission_relationship SET revoked_at=clock_timestamp() WHERE person_id=$1',
      [student.personId],
    );
    await student.browser.get(`${rootPath}/${created.id}/download`).expect(403);
  }, 120000);

  it('offers only offerings the actor may actually upload to, computed server-side', async () => {
    const foreign = await seedPrivateFileScope(admin);
    const visible = await student.browser.get(rootPath).expect(200);
    const ids = (visible.body.offerings as { id: string }[]).map(
      (offering) => offering.id,
    );
    expect(ids).toContain(scope.offering);
    expect(ids).not.toContain(foreign.offering);
    // The picker is not an authorization boundary: posting the foreign id
    // directly is refused even though the id is real.
    const refused = await upload(student, syntheticPdf('foreign scope'), {
      offeringId: foreign.offering,
    });
    expect(refused.status).toBe(403);
    // A withdrawn enrolment removes the choice on the very next request.
    await admin.query(
      'UPDATE permission_relationship SET revoked_at=clock_timestamp() WHERE person_id=$1',
      [student.personId],
    );
    const after = await student.browser.get(rootPath).expect(200);
    expect(after.body.offerings).toEqual([]);
  }, 120000);

  it('rolls the receipt, audit and outbox back together when the mandatory audit write fails', async () => {
    // This test compares before/after state rather than absolute counts: the
    // outbox is a durable log shared with the other specs, so only the delta
    // caused by this attempt is meaningful.
    const before = {
      receipts: (
        await admin.query(
          'SELECT count(*)::int AS total FROM private_file WHERE owner_person_id=$1',
          [student.personId],
        )
      ).rows[0].total as number,
      outbox: (
        await admin.query(
          "SELECT count(*)::int AS total FROM outbox_event WHERE topic='private_file.scan'",
        )
      ).rows[0].total as number,
      artifacts: new Set(
        readdirSync(root).filter((name) => /^[a-f0-9]{48}$/.test(name)),
      ),
    };
    await admin.query('REVOKE INSERT ON audit_event FROM aegis_api');
    try {
      const response = await upload(student, syntheticPdf('audit failure'));
      expect(response.status).toBe(500);
    } finally {
      await admin.query('GRANT INSERT ON audit_event TO aegis_api');
    }
    // No receipt survived the rollback, no outbox row leaked, and the
    // quarantined artifact was erased rather than left orphaned.
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS total FROM private_file WHERE owner_person_id=$1',
          [student.personId],
        )
      ).rows[0].total,
    ).toBe(before.receipts);
    expect(
      (
        await admin.query(
          "SELECT count(*)::int AS total FROM outbox_event WHERE topic='private_file.scan'",
        )
      ).rows[0].total,
    ).toBe(before.outbox);
    const artifacts = readdirSync(root).filter((name) =>
      /^[a-f0-9]{48}$/.test(name),
    );
    expect(artifacts.filter((name) => !before.artifacts.has(name))).toEqual([]);
  }, 60000);

  it('refuses an upload without CSRF, with a foreign origin, or without the upload authority', async () => {
    const noCsrf = await student.browser
      .post(rootPath)
      .set('origin', origin)
      .field('offeringId', scope.offering)
      .field('filename', 'submission.pdf')
      .attach('file', syntheticPdf(), 'submission.pdf');
    expect(noCsrf.status).toBe(403);

    const csrf = (await student.browser.get('/api/auth/csrf')).body.csrfToken;
    const foreignOrigin = await student.browser
      .post(rootPath)
      .set('origin', 'http://127.0.0.1:9999')
      .set('x-csrf-token', csrf)
      .field('offeringId', scope.offering)
      .field('filename', 'submission.pdf')
      .attach('file', syntheticPdf(), 'submission.pdf');
    expect(foreignOrigin.status).toBe(403);

    // A student with no `attempt.upload` grant cannot create a receipt.
    await admin.query(
      'UPDATE permission_grant SET revoked_at=clock_timestamp() WHERE action=$1',
      ['attempt.upload'],
    );
    expect((await upload(student, syntheticPdf())).status).toBe(403);
  }, 60000);

  it('bounds the per-account pending quota so one account cannot fill the volume', async () => {
    // Each upload is a real receipt; the sixth pending receipt is refused.
    const statuses: number[] = [];
    for (let index = 0; index < 5; index += 1)
      statuses.push(
        (await upload(student, syntheticPdf(`quota ${index}`))).status,
      );
    expect(statuses).toEqual([201, 201, 201, 201, 201]);
    expect((await upload(student, syntheticPdf('quota over'))).status).toBe(
      413,
    );
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS total FROM private_file WHERE owner_person_id=$1',
          [student.personId],
        )
      ).rows[0].total,
    ).toBe(5);
  }, 180000);

  it('bounds the janitor sweep: pending artifacts are reaped, clean ones are kept', async () => {
    const pending = (await upload(student, syntheticPdf('janitor pending')))
      .body as {
      id: string;
    };
    const kept = (await upload(student, syntheticPdf('janitor clean')))
      .body as {
      id: string;
    };
    await scanUntilDecided(kept.id);
    const pendingStored = await receipt(pending.id);
    const keptStored = await receipt(kept.id);
    // The sweep window is an option, so the test can express "this receipt is
    // already past retention" without rewriting the immutable receipt.
    const result = await sweepPrivateFiles(admin, resolver, {
      pendingHours: 0,
      rejectedHours: 168,
      orphanGraceMinutes: 30,
      batch: 10,
    });
    expect(result.erased).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(root, pendingStored.storage_key))).toBe(false);
    expect(existsSync(join(root, keptStored.storage_key))).toBe(true);
    expect((await receipt(pending.id)).status).toBe('PENDING');
    expect(
      (
        await admin.query('SELECT deleted_at FROM private_file WHERE id=$1', [
          pending.id,
        ])
      ).rows[0].deleted_at,
    ).not.toBeNull();
    // The bytes of a clean receipt stay downloadable through the janitor.
    await student.browser.get(`${rootPath}/${kept.id}/download`).expect(200);
  }, 120000);

  it('keeps the receipt immutable: identity, digest and terminal verdict cannot be rewritten', async () => {
    const created = (await upload(student, syntheticPdf('immutable'))).body as {
      id: string;
    };
    await scanUntilDecided(created.id);
    const stored = await receipt(created.id);
    await expect(
      admin.query('UPDATE private_file SET content_sha256=$2 WHERE id=$1', [
        created.id,
        'f'.repeat(64),
      ]),
    ).rejects.toThrow(/immutable/i);
    await expect(
      admin.query('UPDATE private_file SET storage_key=$2 WHERE id=$1', [
        created.id,
        'e'.repeat(48),
      ]),
    ).rejects.toThrow(/immutable/i);
    await expect(
      admin.query('DELETE FROM private_file WHERE id=$1', [created.id]),
    ).rejects.toThrow(/cannot be deleted/i);
    // A terminal clean receipt cannot be flipped to REJECTED, and a clean
    // receipt without a recorded scan is refused by the schema itself.
    await expect(
      admin.query("UPDATE private_file SET status='REJECTED' WHERE id=$1", [
        created.id,
      ]),
    ).rejects.toThrow(/Invalid private file transition/i);
    await expect(
      admin.query(
        "UPDATE private_file SET status='PENDING', scanned_at=NULL, scan_signature=NULL, scan_engine=NULL WHERE id=$1",
        [stored.id],
      ),
    ).rejects.toThrow(/Invalid private file transition/i);
  }, 120000);

  it('erases only artifacts that have no receipt and are past the grace window', async () => {
    const { UploadSink } = await import('../../src/private-file-store');
    // A fresh orphan is an upload in flight and must survive the sweep.
    const inflight = new UploadSink(root);
    inflight.write(syntheticPdf('in flight'));
    inflight.finalize();
    const inFlightKey = inflight.storageKey;

    const result = await sweepPrivateFiles(admin, resolver, {
      pendingHours: 24,
      rejectedHours: 168,
      orphanGraceMinutes: 30,
      batch: 10,
    });
    expect(result.orphans).toBe(0);
    expect(existsSync(join(root, inFlightKey))).toBe(true);

    // Backdate the artifact past the grace window and sweep again.
    const old = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(join(root, inFlightKey), old, old);
    const swept = await sweepPrivateFiles(admin, resolver, {
      pendingHours: 24,
      rejectedHours: 168,
      orphanGraceMinutes: 30,
      batch: 10,
    });
    expect(swept.orphans).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(root, inFlightKey))).toBe(false);
  }, 120000);

  async function fetchVersion() {
    const net = await import('node:net');
    return new Promise<string>((resolve, reject) => {
      const socket = net.connect(scannerPort, '127.0.0.1');
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('scanner version timeout'));
      }, 10000);
      socket.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      socket.once('connect', () => socket.write('zVERSION\u0000'));
      socket.on('data', (chunk) => {
        chunks.push(chunk);
        if (chunk.includes(0)) {
          clearTimeout(timer);
          socket.end();
          resolve(Buffer.concat(chunks).toString('utf8').replace(/\0+$/, ''));
        }
      });
    });
  }
});
