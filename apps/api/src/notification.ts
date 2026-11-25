import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { Prisma } from './generated/prisma/client';
import { readEnvironment } from './environment';
import { databaseTimeouts } from './database-timeouts';
import { decryptMail, type MailPurpose } from './mail-crypto';
import { logger } from './logger';

/**
 * One notification lifecycle for invitations, recovery links and account
 * security notices.
 *
 * A notification row is written by the business transaction together with its
 * `outbox_event`, so a mutation cannot commit without the notification and a
 * notification cannot exist without a committed mutation. The worker delivers
 * it through a pg-boss job and a bounded reconciliation sweep; the row state,
 * not the job, is the source of truth.
 *
 * Only `queued` rows are deliverable. A row that becomes terminal never
 * becomes deliverable again, so a delayed, replayed or duplicated job cannot
 * resurrect an expired action link. Exactly-once external delivery is **not**
 * claimed: the row is marked `sent` only after the local capture endpoint
 * accepts the message, and a crash between acceptance and commit can produce a
 * second copy. Every link is single-use, so a duplicate copy cannot be redeemed
 * twice.
 */

export const notificationQueue = 'notification.deliver';

export const notificationKinds = [
  'invitation-activation',
  'recovery-link',
  'recovery-completed',
  'account-suspended',
  'account-closed',
  'sessions-revoked',
] as const;
export type NotificationKind = (typeof notificationKinds)[number];

export const linkKinds: readonly NotificationKind[] = [
  'invitation-activation',
  'recovery-link',
];

export function isLinkKind(kind: string) {
  return (linkKinds as readonly string[]).includes(kind);
}

/** Five attempts, then the row is terminally failed. */
export const notificationMaxAttempts = 5;
/** Backoff after attempt N fails, in seconds; the last value repeats. */
export const notificationRetryDelays = [5, 20, 60, 180] as const;

const templates: Record<NotificationKind, { subject: string }> = {
  'invitation-activation': {
    subject: 'Activate your local synthetic Aegis account',
  },
  'recovery-link': { subject: 'Aegis local: assisted account recovery' },
  'recovery-completed': {
    subject: 'Aegis local: account recovery completed',
  },
  'account-suspended': { subject: 'Aegis local: account suspended' },
  'account-closed': { subject: 'Aegis local: account closed' },
  'sessions-revoked': { subject: 'Aegis local: signed out everywhere' },
};

/**
 * Notices carry no action link, so their body is fixed text. A notice never has
 * a `token_id` or a delivery secret, which the table constraints also enforce.
 */
const noticeTemplates: Record<
  Exclude<NotificationKind, 'invitation-activation' | 'recovery-link'>,
  { text: string }
> = {
  'recovery-completed': {
    text: 'Your password was changed through assisted recovery. Sign in with the new password and enroll a fresh authenticator before any learning access. If you did not ask for this, contact your local operator.\nعرض محلي ببيانات اصطناعية فقط.',
  },
  'account-suspended': {
    text: 'Your account was suspended by an authorised officer. Existing sessions, factors and codes were ended. Contact your local operator.\nعرض محلي ببيانات اصطناعية فقط.',
  },
  'account-closed': {
    text: 'Your account access was closed on request or decision. Retained academic records are not deleted by closure. Contact your local operator.\nعرض محلي ببيانات اصطناعية فقط.',
  },
  'sessions-revoked': {
    text: 'All sessions for your account were ended. Your authenticator and recovery codes are unchanged. Sign in again if this was you.\nعرض محلي ببيانات اصطناعية فقط.',
  },
};

export type NotificationDraft = {
  userId: string;
  kind: NotificationKind;
  /** Required for link kinds, absent for notices. */
  tokenId?: string;
  secretPurpose?: MailPurpose;
  encryptedSecret?: string;
};

const linkPath: Partial<Record<NotificationKind, string>> = {
  'invitation-activation': '/activate',
  'recovery-link': '/recovery/complete',
};

function dedupeKey(draft: NotificationDraft, id: string) {
  return isLinkKind(draft.kind) ? `link:${draft.tokenId}` : `notice:${id}`;
}

/**
 * Write the notification and its outbox event inside the caller's transaction.
 * Any failure here rolls the business mutation back, which is why invitations
 * and recovery transitions never commit a notification they cannot deliver.
 */
export async function scheduleNotification(
  transaction: Prisma.TransactionClient,
  draft: NotificationDraft,
  id = randomUUID(),
) {
  const tokenId = draft.tokenId ?? null;
  const purpose = draft.secretPurpose ?? null;
  if (isLinkKind(draft.kind) !== (tokenId !== null))
    throw new Error('A notification kind and token binding disagree');
  if ((purpose !== null) !== (draft.encryptedSecret !== undefined))
    throw new Error('A delivery secret requires its purpose');
  await transaction.$executeRaw`INSERT INTO notification (id, user_id, kind,
      token_id, secret_purpose, encrypted_secret, dedupe_key)
    VALUES (${id}::uuid, ${draft.userId}::uuid, ${draft.kind}, ${tokenId}::uuid,
      ${purpose}, ${draft.encryptedSecret ?? null}, ${dedupeKey(draft, id)})`;
  await transaction.$executeRaw`INSERT INTO outbox_event (id, topic, dedupe_key, payload)
    VALUES (gen_random_uuid(), ${notificationQueue}, ${`notification:${id}`},
      ${JSON.stringify({ notificationId: id })}::jsonb)
    ON CONFLICT (dedupe_key) DO NOTHING`;
  return id;
}

export type LocalMail = {
  to: string;
  subject: string;
  text: string;
};

export type NotificationTransport = (mail: LocalMail) => Promise<void>;

/**
 * The only supported destination is the mail-capture sink: loopback locally,
 * the private Compose service in a synthetic release. An
 * external provider is not configured and cannot be selected from data.
 */
export function notificationEndpoint(
  environment: { NODE_ENV?: string; APP_MODE?: string } = process.env,
) {
  if (environment.APP_MODE === 'synthetic-release')
    return 'http://mailpit:8025/api/v1/send';
  return `http://127.0.0.1:${environment.NODE_ENV === 'test' ? 58025 : 8025}/api/v1/send`;
}

export function localMailTransport(
  endpoint = notificationEndpoint(),
  timeoutMs = 2000,
): NotificationTransport {
  return async (mail) => {
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        From: { Email: 'aegis@example.invalid', Name: 'Aegis local' },
        To: [{ Email: mail.to }],
        Subject: mail.subject,
        Text: mail.text,
      }),
    });
    if (!response.ok) throw new Error('Local delivery rejected');
    await response.body?.cancel();
  };
}

type Candidate = {
  id: string;
  kind: NotificationKind;
  status: string;
  attempts: number;
  encrypted_secret: string | null;
  secret_purpose: MailPurpose | null;
  token_id: string | null;
  email: string;
  account_status: string;
  disabled_at: Date | null;
  purpose: string | null;
  expires_at: Date | null;
  consumed_at: Date | null;
  request_status: string | null;
};

type Outcome =
  'delivered' | 'expired' | 'failed' | 'retried' | 'skipped' | 'ignored';

export type DeliverySummary = Record<Outcome, number>;

const emptySummary = (): DeliverySummary => ({
  delivered: 0,
  expired: 0,
  failed: 0,
  retried: 0,
  skipped: 0,
  ignored: 0,
});

/**
 * Why an action link is no longer deliverable. Returning a reason rather than a
 * boolean keeps the sanitized operator status meaningful while never exposing
 * the action itself.
 */
function unusableReason(candidate: Candidate): string | null {
  if (candidate.account_status === 'CLOSED' || candidate.disabled_at)
    return 'account-ineligible';
  if (candidate.kind === 'invitation-activation') {
    if (
      candidate.purpose !== 'INVITATION' ||
      candidate.consumed_at ||
      !candidate.expires_at ||
      candidate.expires_at.getTime() <= Date.now()
    )
      return candidate.consumed_at ? 'action-consumed' : 'action-expired';
    return candidate.account_status === 'INVITED' ? null : 'account-ineligible';
  }
  // recovery-link
  if (
    candidate.purpose !== 'ASSISTED_RECOVERY' ||
    candidate.consumed_at ||
    !candidate.expires_at ||
    candidate.expires_at.getTime() <= Date.now()
  )
    return candidate.consumed_at ? 'action-consumed' : 'action-expired';
  if (candidate.request_status !== 'APPROVED') return 'action-revoked';
  return candidate.account_status === 'RECOVERY_HOLD'
    ? null
    : 'account-ineligible';
}

function body(candidate: Candidate, token: string) {
  const template = templates[candidate.kind];
  const expires = candidate.expires_at?.toISOString();
  if (candidate.kind === 'recovery-link')
    return `An authorised support officer recorded your recovery. Set a new password and enroll a fresh authenticator; ordinary access stays blocked until MFA verification succeeds. This link expires at ${expires} and works once.\n${readEnvironment().APP_ORIGIN}${linkPath[candidate.kind]}#token=${token}\nSynthetic local demonstration only.\nعرض محلي ببيانات اصطناعية فقط.`;
  return `Set your own password. This link expires at ${expires}. MFA is required before learning access.\n${readEnvironment().APP_ORIGIN}${linkPath[candidate.kind]}#token=${token}\nSynthetic local demonstration only.\nعرض محلي ببيانات اصطناعية فقط.`;
}

async function finish(
  client: PoolClient,
  candidate: Candidate,
  status: 'expired' | 'revoked' | 'failed',
  reason: string,
) {
  // Erasing the ciphertext is part of the same statement that closes the row,
  // so there is no window in which a dead link is still decryptable.
  await client.query(
    `UPDATE notification SET status = $2, reason = $3,
       finished_at = clock_timestamp(), encrypted_secret = NULL
     WHERE id = $1 AND status = 'queued'`,
    [candidate.id, status, reason],
  );
}

async function attempt(
  client: PoolClient,
  candidate: Candidate,
  transport: NotificationTransport,
): Promise<Outcome> {
  const reason = isLinkKind(candidate.kind)
    ? unusableReason(candidate)
    : candidate.account_status === 'CLOSED' &&
        candidate.kind !== 'account-closed'
      ? 'account-ineligible'
      : null;
  if (reason) {
    await finish(
      client,
      candidate,
      reason === 'action-revoked' ? 'revoked' : 'expired',
      reason,
    );
    return 'expired';
  }
  if (!candidate.email.endsWith('@example.invalid')) {
    // The destination allowlist is a server-side decision; an address outside
    // the synthetic sink is never attempted and never retried.
    await finish(client, candidate, 'failed', 'destination-not-approved');
    return 'failed';
  }
  let token = '';
  if (isLinkKind(candidate.kind)) {
    try {
      if (!candidate.encrypted_secret || !candidate.secret_purpose)
        throw new Error('Missing delivery secret');
      token = decryptMail(
        candidate.secret_purpose,
        candidate.token_id!,
        candidate.encrypted_secret,
      );
    } catch {
      await finish(client, candidate, 'failed', 'secret-invalid');
      return 'failed';
    }
  }
  const template = templates[candidate.kind];
  const text = isLinkKind(candidate.kind)
    ? body(candidate, token)
    : noticeTemplates[
        candidate.kind as Exclude<
          NotificationKind,
          'invitation-activation' | 'recovery-link'
        >
      ].text;
  try {
    await transport({ to: candidate.email, subject: template.subject, text });
  } catch {
    const attempts = candidate.attempts + 1;
    if (attempts >= notificationMaxAttempts) {
      await client.query(
        `UPDATE notification SET status = 'failed', reason = 'retry-exhausted',
           finished_at = clock_timestamp(), encrypted_secret = NULL,
           attempts = $2
         WHERE id = $1 AND status = 'queued'`,
        [candidate.id, attempts],
      );
      return 'failed';
    }
    const delay =
      notificationRetryDelays[
        Math.min(attempts - 1, notificationRetryDelays.length - 1)
      ]!;
    await client.query(
      `UPDATE notification SET attempts = $2, reason = 'delivery-failed',
         next_attempt_at = clock_timestamp() + make_interval(secs => $3)
       WHERE id = $1 AND status = 'queued'`,
      [candidate.id, attempts, delay],
    );
    return 'retried';
  }
  await client.query(
    `UPDATE notification SET status = 'sent', finished_at = clock_timestamp(),
       encrypted_secret = NULL, attempts = $2, reason = NULL
     WHERE id = $1 AND status = 'queued'`,
    [candidate.id, candidate.attempts + 1],
  );
  return 'delivered';
}

const candidateQuery = `SELECT notification.id, notification.kind,
    notification.status, notification.attempts, notification.encrypted_secret,
    notification.secret_purpose, notification.token_id,
    account.email_canonical AS email, account.status AS account_status,
    account.disabled_at, token.purpose, token.expires_at, token.consumed_at,
    request.status AS request_status
  FROM notification
  JOIN user_account account ON account.id = notification.user_id
  LEFT JOIN action_token token ON token.id = notification.token_id
  LEFT JOIN recovery_request request ON request.id = token.recovery_request_id`;

export type DeliveryOptions = {
  transport?: NotificationTransport;
  /** Deliver only this row, as a pg-boss job does. */
  only?: string;
  batch?: number;
};

/**
 * Deliver every due queued row, or the single row a job names. Rows are claimed
 * with `FOR UPDATE SKIP LOCKED`, so two workers cannot both own one row and a
 * crashed worker's row is picked up once its transaction ends.
 */
export async function deliverNotifications(
  pool: Pool,
  options: DeliveryOptions = {},
): Promise<DeliverySummary> {
  const transport = options.transport ?? localMailTransport();
  const summary = emptySummary();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const rows = options.only
      ? (
          await client.query<Candidate>(
            `${candidateQuery} WHERE notification.id = $1
             AND notification.status = 'queued'
             AND notification.next_attempt_at <= clock_timestamp()
             FOR UPDATE OF notification SKIP LOCKED`,
            [options.only],
          )
        ).rows
      : (
          await client.query<Candidate>(
            `${candidateQuery} WHERE notification.status = 'queued'
             AND notification.next_attempt_at <= clock_timestamp()
             ORDER BY notification.next_attempt_at
             LIMIT $1
             FOR UPDATE OF notification SKIP LOCKED`,
            [options.batch ?? 5],
          )
        ).rows;
    for (const row of rows) {
      const outcome = await attempt(client, row, transport);
      summary[outcome] += 1;
    }
    if (rows.length === 0 && options.only) summary.skipped += 1;
    await client.query('COMMIT');
    return summary;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * pg-boss handler. A duplicate, replayed or late job finds a terminal row and
 * does nothing; only a database failure is thrown so pg-boss retries the job
 * rather than losing it.
 */
export function createNotificationHandler(
  pool: Pool,
  options: Omit<DeliveryOptions, 'only'> = {},
) {
  return async (jobs: { id: string; data: { notificationId: string } }[]) => {
    for (const job of jobs) {
      const summary = await deliverNotifications(pool, {
        ...options,
        only: job.data.notificationId,
      });
      if (summary.skipped) logger.info({ event: 'notification.job.skipped' });
    }
  };
}

export type SweepOptions = {
  /** Finished rows are reclaimed after this many days. */
  retentionDays: number;
  batch: number;
  transport?: NotificationTransport;
};

export const defaultSweepOptions: SweepOptions = {
  retentionDays: 7,
  batch: 200,
};

/**
 * Bounded reconciliation: deliver queued rows whose job was lost (a crash
 * between outbox dispatch and job completion) and reclaim finished rows past
 * retention. A queued row is never deleted, so an undelivered notification
 * cannot silently disappear.
 */
export async function sweepNotifications(
  pool: Pool,
  options: SweepOptions = defaultSweepOptions,
) {
  const delivered = await deliverNotifications(pool, {
    transport: options.transport,
    batch: Math.min(options.batch, 50),
  });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const reclaimed = await client.query<{ id: string }>(
      `DELETE FROM notification WHERE id IN (
         SELECT id FROM notification
         WHERE status <> 'queued'
           AND finished_at < clock_timestamp() - make_interval(days => $1)
         ORDER BY finished_at
         LIMIT $2
       ) RETURNING id`,
      [options.retentionDays, options.batch],
    );
    for (const row of reclaimed.rows) {
      await client.query(
        `INSERT INTO audit_event (id, action, target_id, correlation_id, outcome)
         VALUES (gen_random_uuid(), 'notification.retention', $1,
           gen_random_uuid(), 'success')`,
        [row.id],
      );
    }
    await client.query('COMMIT');
    return { ...delivered, reclaimed: reclaimed.rows.length };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function createNotificationReconciler(
  pool: Pool,
  options: SweepOptions = defaultSweepOptions,
) {
  return async () => {
    try {
      const result = await sweepNotifications(pool, options);
      logger.info({ event: 'notification.sweep.completed', ...result });
    } catch {
      logger.error({ event: 'notification.sweep.failed' });
    }
  };
}

/** A worker pool with the shared bounded timeouts. */
export function notificationPool(connectionString: string) {
  const pool = new Pool({
    connectionString,
    max: 2,
    ...databaseTimeouts,
  });
  pool.on('error', () =>
    logger.error({ event: 'notification.database.failed' }),
  );
  return pool;
}
