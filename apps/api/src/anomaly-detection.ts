import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { logger } from './logger';

/**
 * SRS M10-03: detection rules over the audit trail.
 *
 * The worker runs every rule once a minute. A rule counts matching audit rows
 * in fixed time buckets and raises one `security_alert` per (rule, subject,
 * bucket) once the count reaches its threshold; a later run in the same bucket
 * only raises the count. Each newly raised alert is itself audited, so the
 * detection trail is part of the tamper-evident chain that is exported off host.
 *
 * Every SQL fragment below is a fixed string written here; nothing a request
 * supplies reaches this module.
 *
 * Limits: the rules see only what the application audits. A failed password
 * for an unknown account has no actor, so per-account guessing is detected by
 * volume (`auth.failure-burst`), and per-address patterns are left to the edge
 * (WAF and rate limits) and to its access log in Loki.
 */

export type Severity = 'info' | 'medium' | 'high';

export type DetectionRule = {
  rule: string;
  severity: Severity;
  /** What a security officer reads on the dashboard. */
  description: string;
  /** Who the alert is about: everyone, one acting account, or one event. */
  subject: 'system' | 'account' | 'event';
  /** Bucket width in minutes; ignored for `event` rules. */
  windowMinutes: number;
  threshold: number;
  /** A fixed WHERE fragment over `audit_event`. */
  where: string;
};

const exportActions = [
  'grade.transcript.exported',
  'privacy.self-export',
  'report.exported',
  'report.downloaded',
  'submission.download',
];

export const detectionRules: readonly DetectionRule[] = [
  {
    rule: 'auth.failure-burst',
    severity: 'high',
    description:
      'At least 20 failed sign-in steps across the service within 10 minutes: password spraying or credential stuffing.',
    subject: 'system',
    windowMinutes: 10,
    threshold: 20,
    where: `action IN ('auth.password', 'auth.factor', 'auth.step-up', 'auth.passkey') AND outcome = 'denied'`,
  },
  {
    rule: 'auth.throttle-engaged',
    severity: 'medium',
    description:
      'Sign-in throttling slowed at least 5 requests within 10 minutes: one source is guessing.',
    subject: 'system',
    windowMinutes: 10,
    threshold: 5,
    where: `action LIKE 'auth.%throttled' AND outcome = 'delayed'`,
  },
  {
    rule: 'session.hijack-suspected',
    severity: 'high',
    description:
      'A session cookie was presented from a different browser family and was revoked: possible stolen cookie.',
    subject: 'account',
    windowMinutes: 15,
    threshold: 1,
    where: `action = 'auth.session.binding' AND outcome = 'device-drift-revoked' AND actor_id IS NOT NULL`,
  },
  {
    rule: 'session.network-hopping',
    severity: 'medium',
    description:
      'One account’s session moved network at least 3 times within an hour, each forcing a step-up.',
    subject: 'account',
    windowMinutes: 60,
    threshold: 3,
    where: `action = 'auth.session.binding' AND outcome = 'network-drift-step-up' AND actor_id IS NOT NULL`,
  },
  {
    rule: 'authorization.probing',
    severity: 'high',
    description:
      'One signed-in account was refused at least 15 times within 10 minutes: enumeration or IDOR probing.',
    subject: 'account',
    windowMinutes: 10,
    threshold: 15,
    where: `outcome = 'denied' AND action NOT LIKE 'auth.%' AND actor_id IS NOT NULL`,
  },
  {
    rule: 'data.bulk-export',
    severity: 'medium',
    description:
      'One account downloaded or exported records at least 5 times within an hour: possible data exfiltration.',
    subject: 'account',
    windowMinutes: 60,
    threshold: 5,
    where: `action IN (${exportActions.map((action) => `'${action}'`).join(', ')}) AND outcome = 'success' AND actor_id IS NOT NULL`,
  },
  {
    rule: 'grade.mass-change',
    severity: 'medium',
    description:
      'One account created or changed at least 25 grade drafts or corrections within 10 minutes.',
    subject: 'account',
    windowMinutes: 10,
    threshold: 25,
    where: `action IN ('grade.draft.created', 'grade.draft.updated', 'grade.amendment.requested') AND outcome = 'success' AND actor_id IS NOT NULL`,
  },
  {
    rule: 'privilege.granted',
    severity: 'info',
    description:
      'A privileged role was approved. Expected after a reviewed request; confirm it matches one.',
    subject: 'event',
    windowMinutes: 0,
    threshold: 1,
    where: `action IN ('privilege.approved', 'privilege.granted') AND outcome = 'success'`,
  },
  {
    rule: 'backup.failed',
    severity: 'high',
    description:
      'A scheduled encrypted backup failed. Recovery point objectives are at risk until one succeeds.',
    subject: 'event',
    windowMinutes: 0,
    threshold: 1,
    where: `action = 'backup.failed'`,
  },
];

const nilSubject = '00000000-0000-0000-0000-000000000000';
/** How far back each run looks; longer than the widest window. */
const lookbackMinutes = 120;

function candidates(rule: DetectionRule) {
  if (rule.subject === 'event')
    return `SELECT id AS subject, created_at AS bucket, 1 AS total
      FROM audit_event
      WHERE created_at > clock_timestamp() - interval '${lookbackMinutes} minutes'
      AND ${rule.where}`;
  const subject =
    rule.subject === 'account' ? 'actor_id' : `'${nilSubject}'::uuid`;
  return `SELECT ${subject} AS subject,
      date_bin(interval '${rule.windowMinutes} minutes', created_at, timestamptz '2000-01-01') AS bucket,
      count(*)::int AS total
    FROM audit_event
    WHERE created_at > clock_timestamp() - interval '${lookbackMinutes} minutes'
    AND ${rule.where}
    GROUP BY 1, 2
    HAVING count(*) >= ${rule.threshold}`;
}

export type DetectionSummary = { raised: number; refreshed: number };

/** Run every rule once, in one transaction. */
export async function runDetection(
  client: PoolClient,
): Promise<DetectionSummary> {
  const summary: DetectionSummary = { raised: 0, refreshed: 0 };
  await client.query('BEGIN');
  try {
    for (const rule of detectionRules) {
      const found = await client.query<{
        subject: string;
        bucket: Date;
        total: number;
      }>(candidates(rule));
      for (const hit of found.rows) {
        const id = randomUUID();
        const written = await client.query<{ id: string; inserted: boolean }>(
          `INSERT INTO security_alert(id, rule, severity, subject_kind,
             subject_id, window_start, event_count)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (rule, subject_kind, subject_id, window_start)
           DO UPDATE SET event_count = EXCLUDED.event_count,
             last_seen_at = clock_timestamp()
           WHERE security_alert.event_count < EXCLUDED.event_count
           RETURNING id, (xmax = 0) AS inserted`,
          [
            id,
            rule.rule,
            rule.severity,
            rule.subject,
            hit.subject,
            hit.bucket,
            hit.total,
          ],
        );
        const row = written.rows[0];
        if (!row) continue;
        if (row.inserted) {
          summary.raised += 1;
          await client.query(
            `INSERT INTO audit_event(id, action, target_id, correlation_id, outcome)
             VALUES ($1, 'security.alert.raised', $2, $3, $4)`,
            [randomUUID(), row.id, randomUUID(), rule.severity],
          );
        } else summary.refreshed += 1;
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
  return summary;
}

export function createDetectionHandler(pool: Pool) {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    const client = await pool.connect().catch(() => null);
    try {
      if (!client) throw new Error('no connection');
      const summary = await runDetection(client);
      if (summary.raised)
        logger.warn({ event: 'security.alert.raised', count: summary.raised });
    } catch {
      logger.error({ event: 'security.detection.failed' });
    } finally {
      client?.release();
      running = false;
    }
  };
}

export function ruleDescription(rule: string) {
  return detectionRules.find((entry) => entry.rule === rule)?.description;
}
