import type { Pool, PoolClient } from 'pg';
import { logger } from './logger';

/**
 * SRS M10-03: forward the audit trail and raised detections to Loki.
 *
 * Each run reads audit rows newer than the stored cursor minus a two-minute
 * overlap, so a transaction that committed late with an earlier timestamp is
 * still picked up. Re-sent lines are harmless: Loki drops an entry identical in
 * stream, timestamp and text. Detections are sent when raised or when their
 * count grows, then marked forwarded.
 *
 * Only the minimised audit columns leave the database: action, outcome, ids and
 * the instant. No names, emails, addresses, marks or free text are forwarded.
 * Loki is on an internal network and keeps 30 days (infra/observability).
 *
 * Forwarding is best effort and never blocks the application: if Loki is down
 * the cursor does not move and the next run retries. The database stays the
 * authoritative record.
 */

const overlapMinutes = 2;
const batchLimit = 1000;

type AuditRow = {
  id: string;
  action: string;
  outcome: string;
  actorId: string | null;
  targetId: string | null;
  correlationId: string;
  micros: string;
  createdAt: Date;
};

type AlertRow = {
  id: string;
  rule: string;
  severity: string;
  subjectKind: string;
  subjectId: string;
  windowStart: Date;
  eventCount: number;
  status: string;
  micros: string;
};

type Stream = { stream: Record<string, string>; values: [string, string][] };

export type PushFunction = (body: { streams: Stream[] }) => Promise<void>;

export function lokiPusher(url: string): PushFunction {
  return async (body) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Loki push refused: ${response.status}`);
  };
}

/** Group entries by their label set, as the Loki push API expects. */
export function streamsOf(
  entries: { labels: Record<string, string>; ns: string; line: string }[],
): Stream[] {
  const streams = new Map<string, Stream>();
  for (const entry of entries) {
    const key = JSON.stringify(entry.labels);
    const stream = streams.get(key) ?? { stream: entry.labels, values: [] };
    stream.values.push([entry.ns, entry.line]);
    streams.set(key, stream);
  }
  return [...streams.values()];
}

export type ForwardSummary = { audit: number; alerts: number };

export async function forwardOnce(
  client: PoolClient,
  push: PushFunction,
): Promise<ForwardSummary> {
  const cursor =
    (
      await client.query<{ cursorAt: Date }>(
        `SELECT cursor_at AS "cursorAt" FROM siem_forward_state WHERE stream = 'audit'`,
      )
    ).rows[0]?.cursorAt ?? new Date(0);
  // New rows strictly after the cursor always move it forward; the overlap
  // re-sends the last two minutes so a late-committed row is not skipped.
  const select = `SELECT id, action, outcome, actor_id AS "actorId",
       target_id AS "targetId", correlation_id AS "correlationId",
       (extract(epoch FROM created_at) * 1000000)::bigint::text AS micros,
       created_at AS "createdAt"
     FROM audit_event`;
  const fresh = (
    await client.query<AuditRow>(
      `${select} WHERE created_at > $1::timestamptz
       AND created_at > clock_timestamp() - interval '6 days'
       ORDER BY created_at, id LIMIT ${batchLimit}`,
      [cursor],
    )
  ).rows;
  const overlap = (
    await client.query<AuditRow>(
      `${select} WHERE created_at > $1::timestamptz - interval '${overlapMinutes} minutes'
       AND created_at <= $1::timestamptz
       ORDER BY created_at DESC, id LIMIT ${batchLimit}`,
      [cursor],
    )
  ).rows;
  const audit = [...overlap.reverse(), ...fresh];
  const alerts = (
    await client.query<AlertRow>(
      `SELECT id, rule, severity, subject_kind AS "subjectKind",
         subject_id AS "subjectId", window_start AS "windowStart",
         event_count AS "eventCount", status,
         (extract(epoch FROM last_seen_at) * 1000000)::bigint::text AS micros
       FROM security_alert
       WHERE forwarded_at IS NULL OR forwarded_at < last_seen_at
       ORDER BY last_seen_at LIMIT 200`,
    )
  ).rows;
  if (!audit.length && !alerts.length) return { audit: 0, alerts: 0 };
  await push({
    streams: streamsOf([
      ...audit.map((row) => ({
        labels: {
          source: 'aegis',
          stream: 'audit',
          action: row.action,
          outcome: row.outcome,
        },
        ns: `${row.micros}000`,
        line: JSON.stringify({
          id: row.id,
          action: row.action,
          outcome: row.outcome,
          actorId: row.actorId,
          targetId: row.targetId,
          correlationId: row.correlationId,
        }),
      })),
      ...alerts.map((row) => ({
        labels: {
          source: 'aegis',
          stream: 'alert',
          rule: row.rule,
          severity: row.severity,
        },
        ns: `${row.micros}000`,
        line: JSON.stringify({
          id: row.id,
          rule: row.rule,
          severity: row.severity,
          subject: `${row.subjectKind}:${row.subjectId}`,
          windowStart: row.windowStart.toISOString(),
          count: row.eventCount,
          status: row.status,
        }),
      })),
    ]),
  });
  if (fresh.length)
    await client.query(
      `INSERT INTO siem_forward_state(stream, cursor_at) VALUES ('audit', $1)
       ON CONFLICT (stream) DO UPDATE SET cursor_at = GREATEST(siem_forward_state.cursor_at, EXCLUDED.cursor_at)`,
      [fresh[fresh.length - 1]!.createdAt],
    );
  for (const alert of alerts)
    await client.query(
      `UPDATE security_alert SET forwarded_at = clock_timestamp() WHERE id = $1`,
      [alert.id],
    );
  return { audit: fresh.length, alerts: alerts.length };
}

export function createForwardHandler(pool: Pool, push: PushFunction) {
  let running = false;
  let failing = false;
  return async () => {
    if (running) return;
    running = true;
    const client = await pool.connect().catch(() => null);
    try {
      if (!client) throw new Error('no connection');
      await forwardOnce(client, push);
      if (failing) logger.info({ event: 'siem.forward.recovered' });
      failing = false;
    } catch {
      // Logged once per outage, not every 15 seconds.
      if (!failing) logger.error({ event: 'siem.forward.failed' });
      failing = true;
    } finally {
      client?.release();
      running = false;
    }
  };
}
