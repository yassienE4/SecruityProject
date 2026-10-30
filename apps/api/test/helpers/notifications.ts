import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { logger } from '../../src/logger';
import { encryptMail, tokenDigest } from '../../src/mail-crypto';
import {
  deliverNotifications,
  notificationPool,
  type DeliveryOptions,
  type DeliverySummary,
} from '../../src/notification';

/**
 * Synthetic notification fixtures and local-mail probes.
 *
 * Everything here refuses to run outside disposable test mode: the helpers read
 * the real worker role, the real Mailpit sink and the real audit/outbox tables,
 * so they must never point at the ordinary local database.
 */
function disposable() {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error('Synthetic notification fixtures require disposable mode');
}

export const mailpit = 'http://127.0.0.1:58025';

/** A worker-role pool, exactly as the real worker would use. */
export function workerPool(connectionString: string) {
  disposable();
  return notificationPool(connectionString);
}

/**
 * Deliver through the real worker path. Tests drive this explicitly instead of
 * racing the production timer, so each assertion has a deterministic point at
 * which delivery has happened.
 */
export async function deliver(
  pool: Pool,
  options: DeliveryOptions = {},
): Promise<DeliverySummary> {
  disposable();
  return deliverNotifications(pool, options);
}

export type CapturedMail = {
  ID: string;
  Subject: string;
  Text: string;
  To: { Address: string }[];
};

/**
 * The Mailpit search endpoint returns summaries only, so each captured message
 * is fetched in full. The body is where the action link lives, and the test is
 * about what a recipient would actually see.
 */
export async function mailbox(address: string): Promise<CapturedMail[]> {
  disposable();
  const response = await fetch(
    `${mailpit}/api/v1/search?query=${encodeURIComponent(`to:${address}`)}`,
  );
  if (!response.ok) throw new Error('Local mail capture unavailable');
  const result = (await response.json()) as { messages?: { ID: string }[] };
  const messages: CapturedMail[] = [];
  for (const summary of result.messages ?? []) {
    const detail = await fetch(`${mailpit}/api/v1/message/${summary.ID}`);
    if (!detail.ok) throw new Error('Local mail body unavailable');
    messages.push((await detail.json()) as CapturedMail);
  }
  return messages;
}

export function linkToken(text: string) {
  return /#token=([A-Za-z0-9_-]{43})/.exec(text)?.[1] ?? '';
}

/**
 * Collect every log line the notification code emits while a delivery runs, so
 * the test can assert that no bearer token reached the log at all.
 */
export function captureLogs() {
  const lines: string[] = [];
  const spies = (
    ['info', 'warn', 'error', 'debug', 'fatal', 'trace'] as const
  ).map((level) =>
    jest.spyOn(logger, level).mockImplementation(((first: unknown) => {
      lines.push(JSON.stringify(first));
    }) as never),
  );
  return {
    lines,
    restore() {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

/**
 * Scan every durable place a secret could have leaked into: audit rows,
 * outbox payloads and notification columns. Returns the offending locations so
 * a failure names the leak rather than only asserting a count.
 */
export async function secretLeaks(database: Pool, secret: string) {
  disposable();
  const leaks: string[] = [];
  for (const [table, column] of [
    ['audit_event', 'to_jsonb(audit_event)::text'],
    ['outbox_event', 'payload::text'],
    ['notification', 'to_jsonb(notification)::text'],
  ] as const) {
    const rows = await database.query<{ id: string; row: string }>(
      `SELECT id, ${column} AS row FROM ${table}`,
    );
    for (const row of rows.rows)
      if (row.row.includes(secret)) leaks.push(`${table}:${row.id}`);
  }
  return leaks;
}

export type SeededSink = { userId: string; personId: string; email: string };

/** An account with no password or factor, only enough to be a mail recipient. */
export async function seedRecipient(
  database: Pool | PoolClient,
  input: {
    email?: string;
    status?: string;
    disabled?: boolean;
  } = {},
): Promise<SeededSink> {
  disposable();
  const userId = randomUUID();
  const personId = randomUUID();
  const email = input.email ?? `notice-${randomUUID()}@example.invalid`;
  await database.query('INSERT INTO person(id,display_name) VALUES ($1,$2)', [
    personId,
    `Synthetic notification person ${personId}`,
  ]);
  await database.query(
    `INSERT INTO user_account(id,person_id,email_canonical,status,disabled_at)
     VALUES ($1,$2,$3,$4,$5)`,
    [
      userId,
      personId,
      email,
      input.status ?? 'INVITED',
      input.disabled ? new Date() : null,
    ],
  );
  return { userId, personId, email };
}

export type SeededLink = SeededSink & {
  notificationId: string;
  tokenId: string;
  token: string;
  requestId: string | null;
};

/**
 * A queued link notification with real transient ciphertext, written exactly as
 * the business transaction would: `secret_purpose` travels with the blob
 * because it is part of the authenticated associated data.
 */
export async function seedQueuedLink(
  database: Pool | PoolClient,
  input: {
    kind?: 'invitation-activation' | 'recovery-link';
    email?: string;
    accountStatus?: string;
    disabled?: boolean;
    expiresAt?: Date;
    consumedAt?: Date | null;
    requestStatus?: 'APPROVED' | 'REJECTED';
    purpose?: string;
  } = {},
): Promise<SeededLink> {
  disposable();
  const kind = input.kind ?? 'invitation-activation';
  const recovery = kind === 'recovery-link';
  const sink = await seedRecipient(database, {
    email: input.email,
    status: input.accountStatus ?? (recovery ? 'RECOVERY_HOLD' : 'INVITED'),
    disabled: input.disabled,
  });
  const token = randomBytes(32).toString('base64url');
  const tokenId = randomUUID();
  // `action_token` requires expires_at > created_at, so an already-expired
  // action is seeded with both instants in the past rather than an impossible
  // "created now, expired before" row.
  const expiresAt = input.expiresAt ?? new Date(Date.now() + 30 * 60 * 1000);
  const createdAt = new Date(
    Math.min(Date.now(), expiresAt.getTime()) - 60 * 1000,
  );
  let requestId: string | null = null;
  if (recovery) {
    requestId = randomUUID();
    const recorder = await seedRecipient(database, { status: 'ACTIVE' });
    const requestExpiresAt = new Date(Date.now() + 60 * 60 * 1000);
    const requestedAt = new Date(Date.now() - 60 * 1000);
    if (input.requestStatus === 'REJECTED') {
      // A rejected request is only reachable through the guarded transition: it
      // starts HELD as a privileged request and is then decided by a different
      // person. Inserting the rejected row directly would fake independence.
      const approver = await seedRecipient(database, { status: 'ACTIVE' });
      await database.query(
        `INSERT INTO recovery_request(id,user_id,verification_method,
           channel_reference,recorded_by,privileged,status,requested_at,expires_at)
         VALUES ($1,$2,'TELEPHONE_CALLBACK','REGISTRY_TELEPHONE',$3,true,'HELD',
           $4,$5)`,
        [
          requestId,
          sink.userId,
          recorder.userId,
          requestedAt,
          requestExpiresAt,
        ],
      );
      await database.query(
        `UPDATE recovery_request SET status = 'REJECTED', approved_by = $2,
           decided_at = clock_timestamp(), version = 1 WHERE id = $1`,
        [requestId, approver.userId],
      );
    } else {
      await database.query(
        `INSERT INTO recovery_request(id,user_id,verification_method,
           channel_reference,recorded_by,privileged,status,requested_at,expires_at,
           decided_at,version)
         VALUES ($1,$2,'TELEPHONE_CALLBACK','REGISTRY_TELEPHONE',$3,false,
           'APPROVED',$4,$5,clock_timestamp(),1)`,
        [
          requestId,
          sink.userId,
          recorder.userId,
          requestedAt,
          requestExpiresAt,
        ],
      );
    }
  }
  await database.query(
    `INSERT INTO action_token(id,user_id,purpose,token_hash,created_at,
       expires_at,consumed_at,recovery_request_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      tokenId,
      sink.userId,
      input.purpose ?? (recovery ? 'ASSISTED_RECOVERY' : 'INVITATION'),
      tokenDigest(token),
      createdAt,
      expiresAt,
      input.consumedAt ?? null,
      requestId,
    ],
  );
  const purpose = recovery ? 'recovery' : 'invitation';
  const notificationId = randomUUID();
  await database.query(
    `INSERT INTO notification(id,user_id,kind,token_id,secret_purpose,
       encrypted_secret,status,attempts,dedupe_key,next_attempt_at)
     VALUES ($1,$2,$3,$4,$5,$6,'queued',0,$7,clock_timestamp())`,
    [
      notificationId,
      sink.userId,
      kind,
      tokenId,
      purpose,
      encryptMail(purpose, tokenId, token),
      `link:${tokenId}`,
    ],
  );
  await database.query(
    `INSERT INTO outbox_event(id,topic,dedupe_key,payload)
     VALUES (gen_random_uuid(),'notification.deliver',$1,$2::jsonb)
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [`notification:${notificationId}`, JSON.stringify({ notificationId })],
  );
  return { ...sink, notificationId, tokenId, token, requestId };
}

/** A queued security notice, which never carries a delivery secret. */
export async function seedQueuedNotice(
  database: Pool | PoolClient,
  input: {
    kind?:
      | 'recovery-completed'
      | 'account-suspended'
      | 'account-closed'
      | 'sessions-revoked';
    email?: string;
    accountStatus?: string;
    disabled?: boolean;
    /**
     * Schedule the row this many seconds in the future instead of "now". A
     * deferred row is exactly the state a retry backoff leaves behind: still
     * queued and still owed a delivery, but not yet due.
     */
    deferSeconds?: number;
  } = {},
) {
  disposable();
  const sink = await seedRecipient(database, {
    email: input.email,
    status: input.accountStatus ?? 'ACTIVE',
    disabled: input.disabled,
  });
  const notificationId = randomUUID();
  await database.query(
    `INSERT INTO notification(id,user_id,kind,status,attempts,dedupe_key,
       next_attempt_at)
     VALUES ($1,$2,$3,'queued',0,$4,
       clock_timestamp() + make_interval(secs => $5))`,
    [
      notificationId,
      sink.userId,
      input.kind ?? 'sessions-revoked',
      `notice:${notificationId}`,
      input.deferSeconds ?? 0,
    ],
  );
  return { ...sink, notificationId };
}

/**
 * A notification that is already terminal at a chosen age. Retention reclaims
 * finished rows, and a finished row is immutably terminal, so an old record has
 * to be inserted that way rather than backdated after delivery.
 */
export async function seedFinishedNotice(
  database: Pool | PoolClient,
  input: { ageDays?: number } = {},
) {
  disposable();
  const sink = await seedRecipient(database, { status: 'ACTIVE' });
  const notificationId = randomUUID();
  const ageDays = input.ageDays ?? 30;
  await database.query(
    `INSERT INTO notification(id,user_id,kind,status,attempts,dedupe_key,
       created_at,finished_at,next_attempt_at,reason)
     VALUES ($1,$2,'sessions-revoked','sent',1,$3,
       clock_timestamp() - make_interval(days => $4),
       clock_timestamp() - make_interval(days => $4), clock_timestamp(), NULL)`,
    [notificationId, sink.userId, `notice:${notificationId}`, ageDays],
  );
  return { ...sink, notificationId };
}
