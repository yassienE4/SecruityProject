import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { readEnvironment } from '../../src/environment';
import { detectionRules, runDetection } from '../../src/anomaly-detection';
import { forwardOnce, type PushFunction } from '../../src/siem-forwarder';

/**
 * SRS M10-03: the worker's detection rules and SIEM forwarder, run as the
 * worker's own database identity against audit rows written the way the
 * application writes them. Other suites share the audit table, so assertions
 * are about this suite's own synthetic actors and events.
 */
describe('security detection and SIEM forwarding (SRS M10-03)', () => {
  let admin: Pool;
  let worker: Pool;

  beforeAll(() => {
    const environment = readEnvironment();
    if (
      process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test'
    )
      throw new Error('Disposable database required');
    admin = new Pool({ connectionString: environment.MIGRATION_DATABASE_URL });
    worker = new Pool({ connectionString: environment.WORKER_DATABASE_URL });
  });
  afterAll(async () => {
    await admin?.end();
    await worker?.end();
  });

  async function account() {
    const personId = randomUUID();
    const userId = randomUUID();
    await admin.query('INSERT INTO person (id, display_name) VALUES ($1,$2)', [
      personId,
      'Synthetic detection subject',
    ]);
    await admin.query(
      'INSERT INTO user_account (id, person_id, email_canonical) VALUES ($1,$2,$3)',
      [userId, personId, `detection-${userId}@example.invalid`],
    );
    return userId;
  }

  async function audit(
    action: string,
    outcome: string,
    times: number,
    actorId: string | null = null,
  ) {
    const ids: string[] = [];
    for (let index = 0; index < times; index += 1) {
      const id = randomUUID();
      ids.push(id);
      await admin.query(
        `INSERT INTO audit_event(id, action, actor_id, correlation_id, outcome)
         VALUES ($1, $2, $3, gen_random_uuid(), $4)`,
        [id, action, actorId, outcome],
      );
    }
    return ids;
  }

  async function detect() {
    const client = await worker.connect();
    try {
      return await runDetection(client);
    } finally {
      client.release();
    }
  }

  async function alertsFor(subjectId: string) {
    return (
      await admin.query(
        `SELECT rule, severity, subject_kind AS "subjectKind",
           event_count AS "eventCount", status
         FROM security_alert WHERE subject_id = $1 ORDER BY rule`,
        [subjectId],
      )
    ).rows as {
      rule: string;
      severity: string;
      subjectKind: string;
      eventCount: number;
      status: string;
    }[];
  }

  it('raises one deduplicated alert per account rule and grows it, auditing each new alert', async () => {
    const prober = await account();
    const exporter = await account();
    const hijacked = await account();
    const quiet = await account();
    await audit('report.denied', 'denied', 15, prober);
    await audit('grade.transcript.exported', 'success', 3, exporter);
    await audit('privacy.self-export', 'success', 2, exporter);
    await audit('auth.session.binding', 'device-drift-revoked', 1, hijacked);
    // Below every threshold: nothing is raised.
    await audit('report.denied', 'denied', 3, quiet);
    await audit('grade.transcript.exported', 'success', 1, quiet);

    const first = await detect();
    expect(first.raised).toBeGreaterThanOrEqual(3);
    expect(await alertsFor(prober)).toEqual([
      {
        rule: 'authorization.probing',
        severity: 'high',
        subjectKind: 'account',
        eventCount: 15,
        status: 'OPEN',
      },
    ]);
    expect(await alertsFor(exporter)).toEqual([
      expect.objectContaining({ rule: 'data.bulk-export', eventCount: 5 }),
    ]);
    expect(await alertsFor(hijacked)).toEqual([
      expect.objectContaining({
        rule: 'session.hijack-suspected',
        severity: 'high',
      }),
    ]);
    expect(await alertsFor(quiet)).toEqual([]);

    // A second run in the same window raises nothing new for these subjects,
    // and only grows a count that actually grew.
    await audit('report.denied', 'denied', 2, prober);
    await detect();
    const grown = await alertsFor(prober);
    expect(grown).toHaveLength(1);
    expect(grown[0]!.eventCount).toBe(17);
    const raisedAudit = (
      await admin.query(
        `SELECT count(*)::int AS total FROM audit_event
         WHERE action = 'security.alert.raised' AND target_id IN
           (SELECT id FROM security_alert WHERE subject_id = ANY($1::uuid[]))`,
        [[prober, exporter, hijacked]],
      )
    ).rows[0].total;
    expect(raisedAudit).toBe(3);
  });

  it('raises a service-wide alert for a burst of failed sign-ins and one per privilege grant', async () => {
    await audit('auth.password', 'denied', 20);
    const [grant] = await audit('privilege.approved', 'success', 1);
    await detect();
    expect(
      (
        await admin.query(
          `SELECT count(*)::int AS total FROM security_alert
           WHERE rule = 'auth.failure-burst' AND subject_kind = 'system'
           AND window_start > clock_timestamp() - interval '20 minutes'`,
        )
      ).rows[0].total,
    ).toBeGreaterThanOrEqual(1);
    expect(await alertsFor(grant!)).toEqual([
      expect.objectContaining({
        rule: 'privilege.granted',
        severity: 'info',
        subjectKind: 'event',
      }),
    ]);
  });

  it('keeps alerts append-only and an acknowledgement final, and the worker cannot acknowledge', async () => {
    const subject = await account();
    await audit('auth.session.binding', 'device-drift-revoked', 1, subject);
    await detect();
    const id = (
      await admin.query('SELECT id FROM security_alert WHERE subject_id = $1', [
        subject,
      ])
    ).rows[0].id as string;
    await expect(
      worker.query(
        "UPDATE security_alert SET status = 'ACKNOWLEDGED' WHERE id = $1",
        [id],
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      admin.query('DELETE FROM security_alert WHERE id = $1', [id]),
    ).rejects.toThrow(/never deleted/);
    await expect(
      admin.query('UPDATE security_alert SET event_count = 0 WHERE id = $1', [
        id,
      ]),
    ).rejects.toThrow(/only grows/);
    await admin.query(
      `UPDATE security_alert SET status = 'ACKNOWLEDGED', acknowledged_by = $2,
         acknowledged_at = clock_timestamp() WHERE id = $1`,
      [id, subject],
    );
    await expect(
      admin.query(
        `UPDATE security_alert SET status = 'OPEN', acknowledged_by = NULL,
           acknowledged_at = NULL WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/acknowledgement is final/);
  });

  it('forwards minimised audit rows and alerts to Loki, moves its cursor, and retries after a failure', async () => {
    const actor = await account();
    await audit('auth.session.binding', 'device-drift-revoked', 1, actor);
    await detect();
    const pushed: Parameters<PushFunction>[0][] = [];
    const client = await worker.connect();
    try {
      // A failing push leaves the cursor and the alerts untouched.
      await expect(
        forwardOnce(client, async () => {
          throw new Error('Loki down');
        }),
      ).rejects.toThrow(/Loki down/);
      // Drain everything, then check what this suite's rows looked like.
      for (let run = 0; run < 50; run += 1) {
        const summary = await forwardOnce(client, async (body) => {
          pushed.push(body);
        });
        if (summary.audit === 0 && summary.alerts === 0) break;
      }
    } finally {
      client.release();
    }
    const streams = pushed.flatMap((body) => body.streams);
    const auditLines = streams
      .filter((stream) => stream.stream.stream === 'audit')
      .flatMap((stream) => stream.values.map(([, line]) => line));
    // The two-minute overlap may re-send a row; Loki drops exact duplicates.
    const mine = [
      ...new Map(
        auditLines
          .map((line) => JSON.parse(line) as Record<string, unknown>)
          .filter((entry) => entry.actorId === actor)
          .map((entry) => [entry.id, entry]),
      ).values(),
    ];
    expect(mine).toEqual([
      expect.objectContaining({
        action: 'auth.session.binding',
        outcome: 'device-drift-revoked',
      }),
    ]);
    // Only the minimised columns leave the database.
    expect(Object.keys(mine[0]!).sort()).toEqual([
      'action',
      'actorId',
      'correlationId',
      'id',
      'outcome',
      'targetId',
    ]);
    const alertStream = streams.find(
      (stream) =>
        stream.stream.stream === 'alert' &&
        stream.values.some(([, line]) => line.includes(actor)),
    );
    expect(alertStream?.stream).toEqual({
      source: 'aegis',
      stream: 'alert',
      rule: 'session.hijack-suspected',
      severity: 'high',
    });
    expect(
      (
        await admin.query(
          `SELECT forwarded_at FROM security_alert WHERE subject_id = $1`,
          [actor],
        )
      ).rows[0].forwarded_at,
    ).not.toBeNull();
    for (const stream of streams)
      for (const [ns] of stream.values) expect(ns).toMatch(/^\d{19}$/);
  });

  it('describes every rule and keeps rule names in the shape the table accepts', () => {
    for (const rule of detectionRules) {
      expect(rule.rule).toMatch(/^[a-z]+(\.[a-z-]+)+$/);
      expect(rule.description.length).toBeGreaterThan(20);
    }
  });
});
