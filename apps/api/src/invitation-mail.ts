import { Pool } from 'pg';
import { readEnvironment } from './environment';
import { databaseTimeouts } from './database-timeouts';
import { decryptInvitation } from './invitation-crypto';
import { logger } from './logger';

export function createInvitationMailDispatcher() {
  const environment = readEnvironment();
  const pool = new Pool({
    connectionString: environment.WORKER_DATABASE_URL,
    max: 1,
    ...databaseTimeouts,
  });
  pool.on('error', () =>
    logger.error({ event: 'invitation.mail.database.failed' }),
  );
  let active = false;
  const dispatch = async () => {
    if (active) return;
    active = true;
    const client = await pool.connect().catch(() => {
      active = false;
      throw new Error('Local mail unavailable');
    });
    try {
      await client.query('BEGIN');
      const result = await client.query<{
        token_id: string;
        encrypted_token: string;
        email_canonical: string;
        expires_at: Date;
        usable: boolean;
      }>(`SELECT mail.token_id, mail.encrypted_token, account.email_canonical, token.expires_at,
          (token.purpose = 'INVITATION' AND token.expires_at > clock_timestamp() AND token.consumed_at IS NULL
            AND account.status = 'INVITED' AND account.disabled_at IS NULL) AS usable
        FROM invitation_mail mail JOIN action_token token ON token.id = mail.token_id
        JOIN user_account account ON account.id = token.user_id
        WHERE mail.finished_at IS NULL AND (mail.next_attempt_at <= now() OR token.expires_at <= now())
        ORDER BY token.created_at FOR UPDATE OF mail SKIP LOCKED LIMIT 5`);
      for (const mail of result.rows) {
        if (!mail.usable) {
          await client.query(
            "UPDATE invitation_mail SET encrypted_token = NULL, finished_at = now(), outcome = 'expired' WHERE token_id = $1",
            [mail.token_id],
          );
          continue;
        }
        try {
          const token = decryptInvitation(mail.token_id, mail.encrypted_token);
          if (!mail.email_canonical.endsWith('@example.invalid'))
            throw new Error('Synthetic mail only');
          const response = await fetch(
            `http://127.0.0.1:${environment.NODE_ENV === 'test' ? 58025 : 8025}/api/v1/send`,
            {
              method: 'POST',
              redirect: 'error',
              signal: AbortSignal.timeout(2000),
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                From: { Email: 'aegis@example.invalid', Name: 'Aegis local' },
                To: [{ Email: mail.email_canonical }],
                Subject: 'Activate your local synthetic Aegis account',
                Text: `Set your own password. This link expires at ${mail.expires_at.toISOString()}. MFA is required before learning access.\n${environment.APP_ORIGIN}/activate#token=${token}\nSynthetic local demonstration only.\nعرض محلي ببيانات اصطناعية فقط.`,
              }),
            },
          );
          if (!response.ok) throw new Error('Local delivery failed');
          await response.body?.cancel();
          await client.query(
            "UPDATE invitation_mail SET encrypted_token = NULL, finished_at = now(), outcome = 'delivered', attempts = attempts + 1 WHERE token_id = $1",
            [mail.token_id],
          );
        } catch {
          await client.query(
            "UPDATE invitation_mail SET attempts = LEAST(attempts + 1, 1000000), next_attempt_at = now() + interval '1 minute' WHERE token_id = $1",
            [mail.token_id],
          );
          logger.warn({ event: 'invitation.mail.retry' });
        }
      }
      await client.query('COMMIT');
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      throw new Error('Local mail dispatch failed');
    } finally {
      client.release();
      active = false;
    }
  };
  return { dispatch, close: () => pool.end() };
}
