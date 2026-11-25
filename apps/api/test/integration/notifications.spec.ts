import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { generateSync } from 'otplib';
import { previousTotpEpoch } from '../helpers/totp';
import { createApplication } from '../../src/create-app';
import { readEnvironment } from '../../src/environment';
import {
  defaultSweepOptions,
  localMailTransport,
  notificationKinds,
  notificationMaxAttempts,
  sweepNotifications,
  type NotificationTransport,
} from '../../src/notification';
import { tokenDigest } from '../../src/mail-crypto';
import {
  seedAccount,
  seedPrivilegedRole,
  type SeededAccount,
} from '../helpers/recovery';
import {
  captureLogs,
  linkToken,
  mailbox,
  seedFinishedNotice,
  seedQueuedLink,
  seedQueuedNotice,
  secretLeaks,
  workerPool,
  deliver,
} from '../helpers/notifications';
import { resetAttemptLedger } from '../helpers/attempts';

const password = 'river lantern cotton orbit 472!';

/**
 * The unified notification lifecycle at its real seams: the business
 * transaction writes the row, the worker delivers it to local mail capture, and
 * the operator reads a sanitized projection. Every assertion below reads the
 * real PostgreSQL row and the real Mailpit sink; nothing is stubbed except the
 * injected transport, and only where the test is about a delivery *fault*.
 */
describe('reliable security notifications through real PostgreSQL and local mail', () => {
  let runtime: Awaited<ReturnType<typeof createApplication>>;
  let admin: Pool;
  let worker: Pool;

  beforeAll(async () => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable database required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    runtime = await createApplication();
    // Same reason as the announcements suite: the activation ledger is keyed on
    // the loopback address and shared by every spec, so clear it before creating
    // actors rather than inheriting whatever a larger spec spent.
    await resetAttemptLedger(admin);
    worker = workerPool(environment.WORKER_DATABASE_URL);
  });
  afterAll(async () => {
    await worker?.end();
    await runtime?.close();
    await admin?.end();
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM identity_attempt');
  });

  it('delivers one invitation once even when the job is duplicated and replayed', async () => {
    const link = await seedQueuedLink(admin);
    // The same job twice, then a replay of a terminal row: one message only.
    expect(await deliver(worker, { only: link.notificationId })).toMatchObject({
      delivered: 1,
    });
    expect(await deliver(worker, { only: link.notificationId })).toMatchObject({
      skipped: 1,
      delivered: 0,
    });
    const messages = await mailbox(link.email);
    expect(messages).toHaveLength(1);
    const sent = linkToken(messages[0]!.Text);
    expect(sent).toBe(link.token);
    expect(tokenDigest(sent)).toBe(
      (
        await admin.query('SELECT token_hash FROM action_token WHERE id = $1', [
          link.tokenId,
        ])
      ).rows[0].token_hash,
    );
    const row = (
      await admin.query(
        `SELECT status, attempts, reason, finished_at, encrypted_secret
         FROM notification WHERE id = $1`,
        [link.notificationId],
      )
    ).rows[0];
    expect(row).toMatchObject({
      status: 'sent',
      attempts: 1,
      reason: null,
      encrypted_secret: null,
    });
    expect(row.finished_at).toBeTruthy();
    // The ciphertext is really gone from the row, not just hidden by the query.
    expect(
      (
        await admin.query(
          'SELECT encrypted_secret IS NULL AS erased FROM notification WHERE id = $1',
          [link.notificationId],
        )
      ).rows[0].erased,
    ).toBe(true);
  });

  it('recovers a job lost between dispatch and completion, and admits the crash-after-send window', async () => {
    const link = await seedQueuedLink(admin);
    // A crash between committed enqueue and delivery leaves exactly this state:
    // a queued row whose outbox event was already marked dispatched.
    await admin.query(
      'UPDATE outbox_event SET dispatched_at = now() WHERE dedupe_key = $1',
      [`notification:${link.notificationId}`],
    );
    const sweep = defaultSweepOptions;
    const recovered = await sweepNotifications(worker, sweep);
    expect(recovered.delivered).toBeGreaterThanOrEqual(1);
    expect((await mailbox(link.email)).length).toBe(1);
    // Now the documented limit: the sink accepts the message and the process
    // dies before the acknowledgement commits. The sink has a copy and the row
    // is still queued with its secret, so the next pass sends a second copy.
    // Exactly-once external delivery is not claimed; the link is single-use.
    const second = await seedQueuedLink(admin);
    const sendThenCrash: NotificationTransport = async (mail) => {
      await localMailTransport()(mail);
      throw new Error('Synthetic crash after send');
    };
    // The transport throw models the acknowledgement that never commits: the
    // sink has the message, the row is still queued with its secret, and the
    // scheduler keeps it for another attempt.
    expect(
      await sweepNotifications(worker, { ...sweep, transport: sendThenCrash }),
    ).toMatchObject({ retried: 1, delivered: 0 });
    expect(
      (
        await admin.query(
          'SELECT status, encrypted_secret IS NOT NULL AS retained FROM notification WHERE id = $1',
          [second.notificationId],
        )
      ).rows[0],
    ).toEqual({ status: 'queued', retained: true });
    expect(await mailbox(second.email)).toHaveLength(1);
    await admin.query(
      'UPDATE notification SET next_attempt_at = clock_timestamp() WHERE id = $1',
      [second.notificationId],
    );
    await sweepNotifications(worker, sweep);
    expect(
      (
        await admin.query('SELECT status FROM notification WHERE id = $1', [
          second.notificationId,
        ])
      ).rows[0].status,
    ).toBe('sent');
    // Two copies exist and that is stated plainly, not hidden.
    expect(await mailbox(second.email)).toHaveLength(2);
  });

  it('delivers a recovery link, completes the recovery with it, and then delivers the completion notice', async () => {
    const link = await seedQueuedLink(admin, { kind: 'recovery-link' });
    await deliver(worker, { only: link.notificationId });
    const messages = await mailbox(link.email);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.Text).toContain('/recovery/complete#token=');
    const token = linkToken(messages[0]!.Text);
    expect(token).toBe(link.token);
    const actor = request.agent(runtime.application.getHttpServer());
    const csrf = (await actor.get('/api/auth/csrf')).body.csrfToken;
    await actor
      .post('/api/recovery/complete')
      .set('origin', 'http://127.0.0.1:3000')
      .set('x-csrf-token', csrf)
      .send({ token, password })
      .expect(201, { status: 'mfa-required', authenticated: false });
    const notice = (
      await admin.query(
        `SELECT id, kind, status, encrypted_secret FROM notification
         WHERE user_id = $1 AND kind = 'recovery-completed'`,
        [link.userId],
      )
    ).rows[0];
    expect(notice).toMatchObject({
      kind: 'recovery-completed',
      status: 'queued',
      encrypted_secret: null,
    });
    expect((await mailbox(link.email)).length).toBe(1);
    await deliver(worker, { only: notice.id });
    const after = await mailbox(link.email);
    expect(after.length).toBe(2);
    expect(
      after.some((message) => message.Subject.includes('recovery completed')),
    ).toBe(true);
  });

  const deadActions: [
    string,
    { scenario: 'expired' | 'consumed' | 'revoked' | 'ineligible' },
  ][] = [
    ['expired', { scenario: 'expired' }],
    ['consumed', { scenario: 'consumed' }],
    ['revoked request', { scenario: 'revoked' }],
    ['ineligible account', { scenario: 'ineligible' }],
  ];
  it.each(deadActions)(
    'never delivers a dead %s action and erases its secret in the same statement',
    async (_name, { scenario }) => {
      const link = await seedQueuedLink(admin, {
        kind: 'recovery-link',
        ...(scenario === 'expired'
          ? { expiresAt: new Date(Date.now() - 60_000) }
          : {}),
        ...(scenario === 'consumed' ? { consumedAt: new Date() } : {}),
        ...(scenario === 'ineligible' ? { accountStatus: 'SUSPENDED' } : {}),
        ...(scenario === 'revoked' ? { requestStatus: 'REJECTED' } : {}),
      });
      await deliver(worker, { only: link.notificationId });
      expect(await mailbox(link.email)).toHaveLength(0);
      const row = (
        await admin.query(
          `SELECT status, reason, encrypted_secret, finished_at
           FROM notification WHERE id = $1`,
          [link.notificationId],
        )
      ).rows[0];
      expect(row.encrypted_secret).toBeNull();
      expect(row.finished_at).toBeTruthy();
      expect(['expired', 'revoked']).toContain(row.status);
      expect(row.reason).toMatch(
        /^action-(expired|consumed|revoked)$|^account-ineligible$/,
      );
      // Reading the row back proves the ciphertext column itself is empty, so a
      // delayed mail or a replay has nothing to decrypt.
      expect(
        (
          await admin.query(
            "SELECT length(coalesce(encrypted_secret,'')) AS bytes FROM notification WHERE id = $1",
            [link.notificationId],
          )
        ).rows[0].bytes,
      ).toBe(0);
      expect(
        await deliver(worker, { only: link.notificationId }),
      ).toMatchObject({
        skipped: 1,
      });
      expect(await mailbox(link.email)).toHaveLength(0);
    },
  );

  it('refuses a destination outside the local synthetic sink without retrying it', async () => {
    const link = await seedQueuedLink(admin, { email: 'outsider@example.com' });
    await deliver(worker, { only: link.notificationId });
    expect(
      (
        await admin.query(
          'SELECT status, reason, attempts FROM notification WHERE id = $1',
          [link.notificationId],
        )
      ).rows[0],
    ).toEqual({
      status: 'failed',
      reason: 'destination-not-approved',
      attempts: 0,
    });
    expect(await mailbox(link.email)).toHaveLength(0);
  });

  it('bounds retries at five attempts, then terminally fails and erases the secret', async () => {
    const link = await seedQueuedLink(admin);
    const attempts: number[] = [];
    const failing: NotificationTransport = async () => {
      attempts.push(Date.now());
      throw new Error('Synthetic local mail outage');
    };
    for (let attempt = 1; attempt <= notificationMaxAttempts; attempt++) {
      const result = await deliver(worker, {
        only: link.notificationId,
        transport: failing,
      });
      const row = (
        await admin.query(
          `SELECT status, attempts, reason, encrypted_secret, next_attempt_at,
             finished_at FROM notification WHERE id = $1`,
          [link.notificationId],
        )
      ).rows[0];
      if (attempt < notificationMaxAttempts) {
        expect(result).toMatchObject({ retried: 1 });
        expect(row).toMatchObject({
          status: 'queued',
          attempts: attempt,
          reason: 'delivery-failed',
          finished_at: null,
        });
        // A transient failure keeps the transience: the ciphertext is still
        // sealed and the row is scheduled, not lost.
        expect(row.encrypted_secret).not.toBeNull();
        expect(row.next_attempt_at.getTime()).toBeGreaterThan(Date.now());
        await admin.query(
          'UPDATE notification SET next_attempt_at = clock_timestamp() WHERE id = $1',
          [link.notificationId],
        );
      } else {
        expect(result).toMatchObject({ failed: 1 });
        expect(row).toMatchObject({
          status: 'failed',
          attempts: notificationMaxAttempts,
          reason: 'retry-exhausted',
        });
        expect(row.encrypted_secret).toBeNull();
        expect(row.finished_at).toBeTruthy();
      }
    }
    expect(attempts).toHaveLength(notificationMaxAttempts);
    // An exhausted row is terminal: further attempts pass the bound, not a sixth.
    expect(
      await deliver(worker, {
        only: link.notificationId,
        transport: failing,
      }),
    ).toMatchObject({ skipped: 1, retried: 0 });
    expect(
      (
        await admin.query('SELECT attempts FROM notification WHERE id = $1', [
          link.notificationId,
        ])
      ).rows[0].attempts,
    ).toBe(notificationMaxAttempts);
  });

  it('reclaims only finished rows past retention, with one audit row each and a hard bound', async () => {
    // Deferred, not due: a queued row that the sweep will not deliver. Retention
    // must leave it alone, and the guard must refuse to delete it at all.
    const fresh = await seedQueuedNotice(admin, { deferSeconds: 600 });
    const old = await seedFinishedNotice(admin, { ageDays: 30 });
    const retained = await seedFinishedNotice(admin, { ageDays: 30 });
    const swept = await sweepNotifications(worker, {
      retentionDays: 7,
      batch: 1,
    });
    // The pass is bounded to one row, so one of the two reclaimable rows stays.
    expect(swept.reclaimed).toBe(1);
    const survivors = (
      await admin.query(
        'SELECT count(*)::int AS count FROM notification WHERE id = ANY($1::uuid[])',
        [[old.notificationId, retained.notificationId]],
      )
    ).rows[0].count;
    expect(survivors).toBe(1);
    const reclaimedId =
      (
        await admin.query(
          'SELECT id FROM notification WHERE id = ANY($1::uuid[])',
          [[old.notificationId, retained.notificationId]],
        )
      ).rows[0].id ?? null;
    expect(
      (
        await admin.query(
          "SELECT count(*)::int AS count FROM audit_event WHERE action = 'notification.retention'",
        )
      ).rows[0].count,
    ).toBe(1);
    expect(reclaimedId).not.toBeNull();
    // A second pass reclaims the remaining one and nothing else.
    expect(
      (await sweepNotifications(worker, { retentionDays: 7, batch: 10 }))
        .reclaimed,
    ).toBe(1);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM notification WHERE id = ANY($1::uuid[])',
          [[old.notificationId, retained.notificationId]],
        )
      ).rows[0].count,
    ).toBe(0);
    // An open row is still owed a delivery decision and can never be reclaimed.
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM notification WHERE id = $1',
          [fresh.notificationId],
        )
      ).rows[0].count,
    ).toBe(1);
    await expect(
      admin.query('DELETE FROM notification WHERE id = $1', [
        fresh.notificationId,
      ]),
    ).rejects.toThrow(/queued notification cannot be deleted/i);
  });

  it('keeps the notification row an append-only, non-resurrectable lifecycle', async () => {
    const link = await seedQueuedLink(admin);
    const notificationId = link.notificationId;
    await expect(
      admin.query(
        "UPDATE notification SET kind = 'account-closed' WHERE id = $1",
        [notificationId],
      ),
    ).rejects.toThrow(/identity is immutable/i);
    await expect(
      admin.query('UPDATE notification SET token_id = NULL WHERE id = $1', [
        notificationId,
      ]),
    ).rejects.toThrow(/identity is immutable/i);
    // Attempts and the schedule may move forward but never back while queued.
    await admin.query(
      'UPDATE notification SET attempts = 2, reason = $2 WHERE id = $1',
      [notificationId, 'delivery-failed'],
    );
    await expect(
      admin.query('UPDATE notification SET attempts = 1 WHERE id = $1', [
        notificationId,
      ]),
    ).rejects.toThrow(/cannot decrease/i);
    await deliver(worker, { only: notificationId });
    await expect(
      admin.query(
        "UPDATE notification SET status = 'queued', finished_at = NULL WHERE id = $1",
        [notificationId],
      ),
    ).rejects.toThrow(/terminal/i);
    await expect(
      admin.query(
        "UPDATE notification SET encrypted_secret = 'cmVzZWFyY2hlZA==' WHERE id = $1",
        [notificationId],
      ),
    ).rejects.toThrow(/terminal|cannot be reintroduced/i);
    await expect(
      admin.query('UPDATE notification SET attempts = 0 WHERE id = $1', [
        notificationId,
      ]),
    ).rejects.toThrow(/terminal/i);
    expect(
      (
        await admin.query('SELECT status FROM notification WHERE id = $1', [
          notificationId,
        ])
      ).rows[0].status,
    ).toBe('sent');
  });

  it('exposes only a sanitized operator projection and never a send, retry or reveal route', async () => {
    const link = await seedQueuedLink(admin);
    await seedQueuedNotice(admin);
    const officer = await enrolledOfficer();
    const read = await officer.browser
      .get('/api/security/notifications?limit=5')
      .expect(200);
    expect(Object.keys(read.body).sort()).toEqual([
      'canRetry',
      'counts',
      'items',
      'nextCursor',
    ]);
    expect(read.body.canRetry).toBe(false);
    expect(Object.keys(read.body.counts).sort()).toEqual([
      'expired',
      'failed',
      'queued',
      'revoked',
      'sent',
    ]);
    expect(read.body.items.length).toBeLessThanOrEqual(5);
    for (const item of read.body.items) {
      expect(Object.keys(item).sort()).toEqual([
        'attempts',
        'createdAt',
        'finishedAt',
        'id',
        'kind',
        'reason',
        'secretRetained',
        'status',
      ]);
      expect(JSON.stringify(item)).not.toContain('@example.invalid');
      expect(JSON.stringify(item)).not.toContain(link.token);
      expect(JSON.stringify(item)).not.toContain('encrypted');
    }
    expect(
      read.body.items.some(
        (item: { id: string; secretRetained: boolean }) =>
          item.id === link.notificationId && item.secretRetained === true,
      ),
    ).toBe(true);
    // Unknown query keys and a non-canonical cursor are refused, not repaired.
    await officer.browser.get('/api/security/notifications?send=1').expect(400);
    await officer.browser
      .get('/api/security/notifications?cursor=not-a-cursor')
      .expect(400);
    // There is no mutation route at all.
    const csrf = (await officer.browser.get('/api/auth/csrf')).body.csrfToken;
    await officer.browser
      .post('/api/security/notifications')
      .set('origin', 'http://127.0.0.1:3000')
      .set('x-csrf-token', csrf)
      .send({ id: link.notificationId })
      .expect(404);
    // An authenticated account without the exact governance read is refused.
    const plain = await enrolled(await seedAccount(admin));
    await plain.browser.get('/api/security/notifications').expect(403);
    await request(runtime.application.getHttpServer())
      .get('/api/security/notifications')
      .expect(403);
  });

  it('never leaks a bearer secret into logs, audit rows or outbox payloads', async () => {
    const link = await seedQueuedLink(admin);
    const logs = captureLogs();
    try {
      await deliver(worker, { only: link.notificationId });
      const failing = await seedQueuedLink(admin);
      await deliver(worker, {
        only: failing.notificationId,
        transport: async () => {
          throw new Error(`Synthetic outage for ${link.token}`);
        },
      });
      for (const line of logs.lines) {
        expect(line).not.toContain(link.token);
        expect(line).not.toContain(failing.token);
      }
    } finally {
      logs.restore();
    }
    expect(await secretLeaks(admin, link.token)).toEqual([]);
    const columns = (
      await admin.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'audit_event'",
      )
    ).rows.map((row) => row.column_name as string);
    expect(
      columns.some((column) => /payload|detail|body|message/i.test(column)),
    ).toBe(false);
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS count FROM outbox_event WHERE payload::text LIKE $1',
          [`%${link.token}%`],
        )
      ).rows[0].count,
    ).toBe(0);
    await expect(
      admin.query(
        "UPDATE user_account SET email_canonical = 'mutated@example.invalid' WHERE id = $1",
        [link.userId],
      ),
    ).resolves.toBeDefined();
  });

  it('keeps announcements in-app with no notification kind or email path', async () => {
    expect(notificationKinds.some((kind) => /announce/i.test(kind))).toBe(
      false,
    );
    await expect(
      admin.query(
        `INSERT INTO notification(id,user_id,kind,status,dedupe_key)
         VALUES ($1,$2,'announcement-published','queued',$3)`,
        [randomUUID(), randomUUID(), `announcement:${randomUUID()}`],
      ),
    ).rejects.toThrow();
  });

  async function enrolled(account: SeededAccount) {
    const browser = request.agent(runtime.application.getHttpServer());
    // CSRF is re-read per call: activation rotates the session, so a token
    // captured before the mutation is no longer the caller's token.
    const post = async (path: string, body: object = {}) => {
      const csrf = (await browser.get('/api/auth/csrf')).body.csrfToken;
      return browser
        .post(path)
        .set('origin', 'http://127.0.0.1:3000')
        .set('x-csrf-token', csrf)
        .send(body);
    };
    expect(
      (await post('/api/activation', { token: account.token, password }))
        .status,
    ).toBe(201);
    const enrollment = await post('/api/auth/enrollment');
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
    return { ...account, browser, post };
  }

  async function enrolledOfficer() {
    const officer = await enrolled(await seedAccount(admin));
    await seedPrivilegedRole(admin, { userId: officer.userId });
    return officer;
  }
});
