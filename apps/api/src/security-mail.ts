import { Pool } from 'pg';
import { readEnvironment } from './environment';
import { databaseTimeouts } from './database-timeouts';
import { decryptMail } from './mail-crypto';
import { logger } from './logger';

const templates = {
  'recovery-completed': {
    subject: 'Aegis local: account recovery completed',
    text: 'Your password was changed through assisted recovery. Sign in with the new password and enroll a fresh authenticator before any learning access. If you did not ask for this, contact your local operator.\nعرض محلي ببيانات اصطناعية فقط.',
  },
  'account-suspended': {
    subject: 'Aegis local: account suspended',
    text: 'Your account was suspended by an authorised officer. Existing sessions, factors and codes were ended. Contact your local operator.\nعرض محلي ببيانات اصطناعية فقط.',
  },
  'account-closed': {
    subject: 'Aegis local: account closed',
    text: 'Your account access was closed on request or decision. Retained academic records are not deleted by closure. Contact your local operator.\nعرض محلي ببيانات اصطناعية فقط.',
  },
  'sessions-revoked': {
    subject: 'Aegis local: signed out everywhere',
    text: 'All sessions for your account were ended. Your authenticator and recovery codes are unchanged. Sign in again if this was you.\nعرض محلي ببيانات اصطناعية فقط.',
  },
} as const;
type Template = keyof typeof templates;

/**
 * Local mail capture for recovery links and security notices. Bearer tokens
 * exist only as transient ciphertext and a one-way hash; delivery erases the
 * ciphertext. Exactly-once external delivery is not claimed: a retry may
 * re-send, which is why every link is single-use.
 */
export function createSecurityMailDispatcher() {
  const environment = readEnvironment();
  const pool = new Pool({
    connectionString: environment.WORKER_DATABASE_URL,
    max: 1,
    ...databaseTimeouts,
  });
  pool.on('error', () =>
    logger.error({ event: 'security.mail.database.failed' }),
  );
  const endpoint = `http://127.0.0.1:${environment.NODE_ENV === 'test' ? 58025 : 8025}/api/v1/send`;
  let active = false;

  async function send(email: string, subject: string, text: string) {
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        From: { Email: 'aegis@example.invalid', Name: 'Aegis local' },
        To: [{ Email: email }],
        Subject: subject,
        Text: text,
      }),
    });
    if (!response.ok) throw new Error('Local delivery failed');
    await response.body?.cancel();
  }

  const dispatch = async () => {
    if (active) return;
    active = true;
    const client = await pool.connect().catch(() => {
      active = false;
      throw new Error('Local mail unavailable');
    });
    try {
      await client.query('BEGIN');
      const links = await client.query<{
        token_id: string;
        encrypted_token: string;
        email_canonical: string;
        expires_at: Date;
        recoverable: boolean;
      }>(`SELECT mail.token_id, mail.encrypted_token, account.email_canonical, token.expires_at,
          (token.expires_at > clock_timestamp() AND token.consumed_at IS NULL
            AND token.recovery_request_id IS NOT NULL) AS recoverable
        FROM security_mail mail JOIN action_token token ON token.id = mail.token_id
        JOIN user_account account ON account.id = token.user_id
        WHERE mail.finished_at IS NULL
        AND (mail.next_attempt_at <= now() OR token.expires_at <= now())
        ORDER BY token.created_at FOR UPDATE OF mail SKIP LOCKED LIMIT 5`);
      for (const mail of links.rows) {
        if (!mail.recoverable) {
          await client.query(
            "UPDATE security_mail SET encrypted_token = NULL, finished_at = now(), outcome = 'expired' WHERE token_id = $1",
            [mail.token_id],
          );
          continue;
        }
        try {
          const token = decryptMail(
            'recovery',
            mail.token_id,
            mail.encrypted_token,
          );
          if (!mail.email_canonical.endsWith('@example.invalid'))
            throw new Error('Synthetic mail only');
          await send(
            mail.email_canonical,
            'Aegis local: assisted account recovery',
            `An authorised support officer recorded your recovery. Set a new password and enroll a fresh authenticator; ordinary access stays blocked until MFA verification succeeds. This link expires at ${mail.expires_at.toISOString()} and works once.\n${environment.APP_ORIGIN}/recovery/complete#token=${token}\nSynthetic local demonstration only.\nعرض محلي ببيانات اصطناعية فقط.`,
          );
          await client.query(
            "UPDATE security_mail SET encrypted_token = NULL, finished_at = now(), outcome = 'delivered', attempts = attempts + 1 WHERE token_id = $1",
            [mail.token_id],
          );
        } catch {
          await client.query(
            "UPDATE security_mail SET attempts = LEAST(attempts + 1, 1000000), next_attempt_at = now() + interval '1 minute' WHERE token_id = $1",
            [mail.token_id],
          );
          logger.warn({ event: 'security.mail.retry' });
        }
      }
      const notices = await client.query<{
        id: string;
        template: Template;
        email_canonical: string;
      }>(`SELECT notification.id, notification.template, account.email_canonical
        FROM account_notification notification
        JOIN user_account account ON account.id = notification.user_id
        WHERE notification.delivered_at IS NULL AND notification.next_attempt_at <= now()
        ORDER BY notification.created_at FOR UPDATE OF notification SKIP LOCKED LIMIT 10`);
      for (const notice of notices.rows) {
        const template = templates[notice.template];
        if (!template) continue;
        try {
          if (!notice.email_canonical.endsWith('@example.invalid'))
            throw new Error('Synthetic mail only');
          await send(notice.email_canonical, template.subject, template.text);
          await client.query(
            'UPDATE account_notification SET delivered_at = now(), attempts = attempts + 1 WHERE id = $1',
            [notice.id],
          );
        } catch {
          await client.query(
            "UPDATE account_notification SET attempts = LEAST(attempts + 1, 1000000), next_attempt_at = now() + interval '1 minute' WHERE id = $1",
            [notice.id],
          );
          logger.warn({ event: 'account.notification.retry' });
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
