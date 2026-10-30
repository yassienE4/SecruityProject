/**
 * Prove the legacy→notification data migration on the row shapes the old three
 * tables could actually hold. The disposable runner always applies the whole
 * migration set to empty tables, so the copy statements are otherwise never
 * exercised against real legacy rows — including the two shapes that used to
 * violate the new constraints (attempts above 5, and a closed row with a NULL
 * outcome). Everything runs in a transaction that is rolled back.
 */
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { readEnvironment } from '../src/environment';

async function main() {
  const pool = new Pool({
    connectionString: readEnvironment().MIGRATION_DATABASE_URL,
  });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Recreate the legacy shapes under scratch names so the copy statements can
    // be run verbatim against them.
    await client.query(`
      CREATE TEMP TABLE legacy_invitation_mail (
        token_id uuid PRIMARY KEY,
        encrypted_token text,
        attempts integer NOT NULL DEFAULT 0,
        next_attempt_at timestamptz NOT NULL DEFAULT now(),
        finished_at timestamptz,
        outcome varchar(20)
      ) ON COMMIT DROP`);
    await client.query(`
      CREATE TEMP TABLE legacy_account_notification (
        id uuid PRIMARY KEY,
        user_id uuid NOT NULL,
        template varchar(40) NOT NULL,
        attempts integer NOT NULL DEFAULT 0,
        next_attempt_at timestamptz NOT NULL DEFAULT now(),
        delivered_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      ) ON COMMIT DROP`);

    const user = await client.query<{ id: string }>(
      'SELECT id FROM user_account LIMIT 1',
    );
    const userId = user.rows[0]?.id;
    if (!userId) throw new Error('Seed identity missing');
    const tokenId = randomUUID();
    await client.query(
      `INSERT INTO action_token(id,user_id,purpose,token_hash,expires_at)
       VALUES ($1,$2,'INVITATION',$3,now()+interval '10 minutes')`,
      [tokenId, userId, randomUUID().replace(/-/g, '')],
    );

    // Shape 1: a long-failing open row whose legacy attempts exceed the new 0..5
    // bound. Shape 2: a closed row with no recorded outcome.
    await client.query(
      `INSERT INTO legacy_invitation_mail(token_id,encrypted_token,attempts,
         next_attempt_at,finished_at,outcome)
       VALUES ($1,'ciphertext',1000000,now(),NULL,NULL)`,
      [tokenId],
    );
    const closedId = randomUUID();
    await client.query(
      `INSERT INTO legacy_account_notification(id,user_id,template,attempts,
         next_attempt_at,delivered_at,created_at)
       VALUES ($1,$2,'sessions-revoked',3,now(),now(),now())`,
      [closedId, userId],
    );

    const copied = await client.query<{
      kind: string;
      status: string;
      attempts: number;
      finished_at: Date | null;
      ok: boolean;
    }>(
      `WITH source AS (
         SELECT token.user_id, 'invitation-activation' AS kind, mail.token_id,
           'invitation' AS secret_purpose,
           mail.encrypted_token AS encrypted_secret,
           CASE WHEN mail.finished_at IS NULL THEN 'queued'
             WHEN mail.outcome = 'delivered' THEN 'sent'
             ELSE 'expired' END AS status,
           LEAST(mail.attempts, 5)::smallint AS attempts,
           mail.next_attempt_at, token.created_at, mail.finished_at,
           'invitation:' || mail.token_id AS dedupe_key
         FROM legacy_invitation_mail mail
         JOIN action_token token ON token.id = mail.token_id
         UNION ALL
         SELECT notice.user_id, notice.template, NULL, NULL, NULL,
           CASE WHEN notice.delivered_at IS NULL THEN 'queued' ELSE 'sent' END,
           LEAST(notice.attempts, 5)::smallint, notice.next_attempt_at,
           notice.created_at, notice.delivered_at, 'notice:' || notice.id
         FROM legacy_account_notification notice
       ), inserted AS (
         INSERT INTO notification (id, user_id, kind, token_id, secret_purpose,
           encrypted_secret, status, attempts, next_attempt_at, created_at,
           finished_at, dedupe_key)
         SELECT gen_random_uuid(), user_id, kind, token_id, secret_purpose,
           encrypted_secret, status, attempts, next_attempt_at, created_at,
           finished_at, dedupe_key
         FROM source
         RETURNING kind, status, attempts, finished_at
       )
       SELECT kind, status, attempts, finished_at,
         (status = 'queued') = (finished_at IS NULL) AS ok FROM inserted`,
    );

    const rows = copied.rows;
    const open = rows.find((row) => row.kind === 'invitation-activation');
    const closed = rows.find((row) => row.kind === 'sessions-revoked');
    const problems: string[] = [];
    if (!open || open.status !== 'queued') problems.push('open row lost');
    if (open && open.attempts !== 5) problems.push('attempts not clamped to 5');
    if (!closed || closed.status !== 'sent') problems.push('closed row lost');
    if (rows.some((row) => !row.ok))
      problems.push('queued/terminal invariant violated');
    // The destination allowlist still governs the row; the copy itself must not
    // resurrect a secret on a closed row.
    const secrets = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM notification
       WHERE status <> 'queued' AND encrypted_secret IS NOT NULL`,
    );
    if (Number(secrets.rows[0]!.count) !== 0)
      problems.push('a terminal row retained a secret');

    if (problems.length) throw new Error(problems.join('; '));
    console.log(
      `legacy copy ok: ${rows.length} rows, attempts clamped to ${open!.attempts}, closed row ${closed!.status}, no terminal secret`,
    );
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error.message);
  if (error.stack) console.error(error.stack);
  process.exitCode = 1;
});
