import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { logger } from './logger';
import {
  defaultRetentionPeriods,
  profileRemovalDue,
  profileRemovalInstant,
  retentionPeriods,
  type RetentionName,
  type RetentionPeriods,
} from './privacy-policy';

/**
 * Bounded retention sweep: the local access log, audit rows, expired action
 * tokens, browser sessions, transient delivery secrets and evaluator profiles.
 *
 * Five properties this job is built to have rather than to claim:
 *
 *   * **A testable clock.** `now` is injected and every comparison uses it, so a
 *     boundary is proved on both sides instead of depending on wall-clock timing.
 *     The same instant is handed to PostgreSQL through `aegis.retention_now`, so
 *     the database guards evaluate the same boundary as the sweep.
 *   * **Bounded.** A fixed batch per category and an explicit `LIMIT`, so the job
 *     cannot scan or lock an unbounded set.
 *   * **Idempotent and concurrency-safe.** A profile is claimed by the
 *     conditional `UPDATE ... WHERE removed_at IS NULL`, which takes the row lock
 *     and returns zero rows for the loser of a race; the deletes are bounded by
 *     their own period guards. Two simultaneous runs therefore produce one
 *     closure and one acknowledgement, and a second run over the same window
 *     finds nothing left. No advisory lock and no table-wide `FOR UPDATE` scan is
 *     needed, which matters because the retention identity deliberately holds no
 *     broad write grant.
 *   * **Conservative.** It never deletes a `person`, `user_account`,
 *     `grade_publication`, `grade_amendment`, `submission_attempt`,
 *     `private_file` receipt or any academic row. It ends *access* and reclaims
 *     only rows whose own retention period has genuinely lapsed. Private-file
 *     bytes and receipts stay with the janitor that owns them; this sweep only
 *     writes the reconciliation hand-off for receipts erased since its last run.
 *   * **Auditable.** Every batch that changed something writes an `audit_event`
 *     and a `retention_reconciliation` row **in the same transaction**, so a
 *     failed audit write rolls the whole batch back. The reconciliation row
 *     carries identifiers, a count, a closed period name and an instant — never a
 *     name, address, grade, body or token.
 *
 * Scope note: this verifies retention in the local database only. Exported
 * copies, backups and restored copies are separate operational tickets; nothing
 * here claims they were checked.
 */

export const retentionQueue = 'privacy.retention';

const sessionBatch = 5000;

export type RetentionOptions = {
  /** Periods keyed by the approved names. */
  periods?: RetentionPeriods;
  /** The instant every comparison is made against. */
  now?: Date;
  batch?: number;
  /** Supplied only so a test can pin the sweep's own batch identity. */
  batchId?: string;
};

export type RetentionSummary = {
  batchId: string;
  now: string;
  periods: RetentionPeriods;
  accessLog: number;
  auditEvents: number;
  actionTokens: number;
  deliverySecrets: number;
  /** Browser session rows past their own expiry. */
  sessions: number;
  /** Authentication throttle buckets past their own expiry. */
  identityAttempts: number;
  profilesClosed: number;
  /** Receipts the private-file janitor erased since the last acknowledgement. */
  filesErased: number;
  /** True when a run found nothing to reclaim. */
  noop: boolean;
};

type Client = {
  query: <Row = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Row[]; rowCount: number | null }>;
};

async function acknowledge(
  client: Client,
  input: {
    kind: string;
    subject?: string;
    period?: RetentionName;
    affected: number;
    batchId: string;
    now: Date;
    action: string;
  },
) {
  // Audit first: same transaction, so a refused audit write leaves the reclaimed
  // rows in place rather than destroying them without evidence.
  await client.query(
    `INSERT INTO audit_event(id, action, target_id, correlation_id, outcome, created_at)
     VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), 'success', $3)`,
    [input.action, input.subject ?? null, input.now],
  );
  await client.query(
    `INSERT INTO retention_reconciliation(id, kind, source, subject_user_id,
       period_name, affected, batch_id, occurred_at)
     VALUES (gen_random_uuid(), $1, 'RETENTION_JOB', $2, $3, $4, $5, $6)`,
    [
      input.kind,
      input.subject ?? null,
      input.period ?? null,
      input.affected,
      input.batchId,
      input.now,
    ],
  );
}

/** Hand the injected instant to PostgreSQL so `retention_clock()` agrees. */
async function setClock(client: Client, now: Date) {
  await client.query('SELECT set_config($1, $2, true)', [
    'aegis.retention_now',
    now.toISOString(),
  ]);
}

type DueProfile = {
  userId: string;
  finalDiscussionAt: Date;
  extendedUntil: Date | null;
};

/**
 * Profiles whose removal instant has been reached.
 *
 * The SQL bounds the *scan* — the batch limit is only consumed by rows whose
 * instant has already passed, so a set of not-yet-due profiles cannot starve the
 * job — while the decision itself is `profileRemovalDue`, the same pure function
 * a unit test proves a boundary with.
 *
 * No `FOR UPDATE`: claiming is done by the conditional `UPDATE ... WHERE
 * removed_at IS NULL` below, which takes the row lock and returns zero rows for
 * the loser of a race. That keeps the sweep safe to run twice without needing a
 * table-wide privilege the retention identity deliberately does not have.
 */
async function dueProfiles(
  client: Client,
  now: Date,
  periodDays: number,
  limit: number,
) {
  const rows = await client.query<{
    user_id: string;
    final_discussion_at: Date;
    extended_until: Date | null;
  }>(
    `SELECT profile.user_id, profile.final_discussion_at,
       (SELECT MAX(extension.extended_until) FROM retention_extension extension
        WHERE extension.user_id = profile.user_id) AS extended_until
     FROM evaluator_profile profile
     JOIN user_account account ON account.id = profile.user_id
     WHERE profile.final_discussion_at IS NOT NULL
       AND profile.removed_at IS NULL
       AND account.status <> 'CLOSED'
       AND GREATEST(
         profile.final_discussion_at + make_interval(days => $3),
         COALESCE((SELECT MAX(extension.extended_until)
                   FROM retention_extension extension
                   WHERE extension.user_id = profile.user_id), '-infinity'::timestamptz)
       ) <= $1::timestamptz
     ORDER BY profile.final_discussion_at, profile.user_id
     LIMIT $2`,
    [now.toISOString(), limit, periodDays],
  );
  return rows.rows
    .map((row): DueProfile => ({
      userId: row.user_id,
      finalDiscussionAt: row.final_discussion_at,
      extendedUntil: row.extended_until,
    }))
    .filter((profile) =>
      profileRemovalDue(
        {
          finalDiscussionAt: profile.finalDiscussionAt,
          extendedUntil: profile.extendedUntil,
          periodDays,
        },
        now,
      ),
    );
}

/**
 * End access to one profile after its period and record that the removal
 * decision was taken. `retention_close_profile` is the one shared
 * "close access, delete nothing academic" transition, and it is idempotent: an
 * already closed account returns `false`, so a repeated or concurrent run cannot
 * re-revoke or re-audit.
 *
 * The row is *claimed first* — `UPDATE ... WHERE removed_at IS NULL` — and the
 * access transition runs only for the run that won the claim. That ordering is
 * what makes a losing concurrent run a genuine no-op: it never reaches the
 * closure transition at all, so it cannot end an account's access a moment before
 * it discovers it lost, and it writes no acknowledgement. Both statements are in
 * the caller's transaction, so a failed closure rolls the claim back too.
 */
async function closeProfile(
  client: Client,
  input: {
    userId: string;
    instant: Date;
    batchId: string;
    now: Date;
  },
) {
  const closed = await client.query<{ closed: boolean }>(
    'SELECT retention_remove_profile($1::uuid, $2::timestamptz) AS closed',
    [input.userId, input.instant],
  );
  if (closed.rows[0]?.closed !== true) return false;
  await acknowledge(client, {
    kind: 'PROFILE_CLOSED',
    subject: input.userId,
    period: 'evaluator-profile',
    affected: 1,
    batchId: input.batchId,
    now: input.now,
    action: 'privacy.profile.closed',
  });
  return true;
}

export async function sweepRetention(
  pool: Pool,
  options: RetentionOptions = {},
): Promise<RetentionSummary> {
  const periods = options.periods
    ? retentionPeriods(options.periods)
    : defaultRetentionPeriods;
  const now = options.now ?? new Date();
  const batch = options.batch ?? 200;
  const batchId = options.batchId ?? randomUUID();
  const summary: RetentionSummary = {
    batchId,
    now: now.toISOString(),
    periods,
    accessLog: 0,
    auditEvents: 0,
    actionTokens: 0,
    deliverySecrets: 0,
    sessions: 0,
    identityAttempts: 0,
    profilesClosed: 0,
    filesErased: 0,
    noop: false,
  };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await setClock(client, now);
    // The reclaim runs as the schema owner behind one bounded function, so no
    // runtime identity holds DELETE on evidence. The database re-reads the clock:
    // for a runtime identity an injected instant can only move it backwards.
    const expire = async (kind: 'access-log' | 'audit-event' | 'transient') => {
      const result = await client.query<{ removed: number }>(
        'SELECT retention_expire($1, $2, $3) AS removed',
        [kind, periods[kind], batch],
      );
      return result.rows[0]!.removed;
    };

    // --- evaluator profiles -------------------------------------------------
    for (const profile of await dueProfiles(
      client,
      now,
      periods['evaluator-profile'],
      batch,
    )) {
      const instant = profileRemovalInstant({
        finalDiscussionAt: profile.finalDiscussionAt,
        extendedUntil: profile.extendedUntil,
        periodDays: periods['evaluator-profile'],
      });
      if (!instant) continue;
      if (
        await closeProfile(client, {
          userId: profile.userId,
          instant,
          batchId,
          now,
        })
      )
        summary.profilesClosed += 1;
    }

    // --- access log ---------------------------------------------------------
    summary.accessLog = await expire('access-log');

    // --- audit events -------------------------------------------------------
    // Reclaimed only past the configured audit period. The row recording this
    // reclamation is written at `now`, so it is newer than the window and cannot
    // delete itself.
    summary.auditEvents = await expire('audit-event');

    // --- transient delivery secrets ----------------------------------------
    // A finished notification is required to hold no ciphertext; this is the
    // belt-and-braces reclaim, bounded and idempotent (a null column is not an
    // update, so a repeated run reclaims nothing).
    const erased = await client.query<{ id: string }>(
      `UPDATE notification SET encrypted_secret = NULL
       WHERE id IN (
         SELECT id FROM notification
         WHERE encrypted_secret IS NOT NULL AND status <> 'queued'
         ORDER BY finished_at NULLS LAST
         LIMIT $1
       ) RETURNING id`,
      [batch],
    );
    summary.deliverySecrets = erased.rowCount ?? 0;

    // --- expired action tokens ---------------------------------------------
    // `action_token_retention_guard` refuses an unexpired token and a token any
    // notification still references, so referential integrity survives.
    summary.actionTokens = await expire('transient');

    // --- expired browser sessions -------------------------------------------
    // Anonymous visits each leave a row and nothing else prunes them. The batch
    // is larger because a session row is tiny and cheap to create from outside.
    const sessions = await client.query<{ removed: number }>(
      'SELECT retention_expire_sessions($1) AS removed',
      [sessionBatch],
    );
    summary.sessions = sessions.rows[0]!.removed;

    // --- expired throttle buckets ------------------------------------------
    // Keyed by source and account, so a spraying source leaves rows behind. An
    // expired bucket throttles nothing; it is reclaimed like a session, and is
    // not access evidence, so it writes no reconciliation row of its own.
    const attempts = await client.query<{ removed: number }>(
      'SELECT retention_expire_identity_attempts($1) AS removed',
      [sessionBatch],
    );
    summary.identityAttempts = attempts.rows[0]!.removed;

    // --- rejected and orphaned uploads -------------------------------------
    // The bytes and the `private_file` receipt belong to the janitor; this is
    // only the reconciliation hand-off, so a later restore can answer "which
    // receipts were erased after this backup?". The watermark keeps it
    // idempotent: a repeat run over the same state counts nothing and writes no
    // second row claiming the same erasures.
    const fileWatermark = await client.query<{ occurredAt: Date | null }>(
      `SELECT MAX(occurred_at) AS "occurredAt" FROM retention_reconciliation
       WHERE kind = 'PRIVATE_FILE_ERASED'`,
    );
    const erasedFiles = await client.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM private_file
       WHERE deleted_at IS NOT NULL
       AND ($1::timestamptz IS NULL OR deleted_at > $1::timestamptz)`,
      [fileWatermark.rows[0]?.occurredAt ?? null],
    );
    summary.filesErased = erasedFiles.rows[0]?.total ?? 0;

    const batches: [RetentionName | undefined, number, string, string][] = [
      [
        'access-log',
        summary.accessLog,
        'ACCESS_LOG_EXPIRED',
        'privacy.access-log.expired',
      ],
      [
        'audit-event',
        summary.auditEvents,
        'AUDIT_EXPIRED',
        'privacy.audit.expired',
      ],
      [
        'transient',
        summary.deliverySecrets,
        'DELIVERY_SECRET_ERASED',
        'privacy.secret.erased',
      ],
      [
        'transient',
        summary.actionTokens,
        'ACTION_TOKEN_EXPIRED',
        'privacy.token.expired',
      ],
      [
        // A session carries its own expiry, so no named period applies.
        undefined,
        summary.sessions,
        'SESSION_EXPIRED',
        'privacy.session.expired',
      ],
    ];
    for (const [period, affected, kind, action] of batches) {
      if (affected <= 0) continue;
      await acknowledge(client, {
        kind,
        period,
        affected,
        batchId,
        now,
        action,
      });
    }
    // A file reconciliation row names no period: the janitor's pending/rejected
    // windows are its own reviewed options, not one of these four named periods.
    if (summary.filesErased > 0)
      await acknowledge(client, {
        kind: 'PRIVATE_FILE_ERASED',
        affected: summary.filesErased,
        batchId,
        now,
        action: 'privacy.private-file.erased',
      });

    const changed =
      summary.accessLog +
      summary.auditEvents +
      summary.actionTokens +
      summary.deliverySecrets +
      summary.sessions +
      summary.identityAttempts +
      summary.profilesClosed +
      summary.filesErased;
    if (changed > 0) {
      await client.query(
        `INSERT INTO audit_event(id, action, correlation_id, outcome, created_at)
         VALUES (gen_random_uuid(), 'retention.sweep', gen_random_uuid(),
           'success', $1)`,
        [now],
      );
      await client.query(
        `INSERT INTO retention_reconciliation(id, kind, source, period_name,
           affected, batch_id, occurred_at)
         VALUES (gen_random_uuid(), 'RETENTION_SWEEP', 'RETENTION_JOB', NULL,
           $1, $2, $3)`,
        [changed, batchId, now],
      );
    } else {
      summary.noop = true;
    }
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
 * The private-file hand-off lives inside `sweepRetention` on purpose.
 *
 * There is deliberately no second, standalone acknowledgement function: a
 * separate entry point would be a second watermark implementation that could
 * drift from the one the sweep uses, and the count must be written in the *same
 * transaction* as the batch it describes. One place computes `filesErased`, from
 * `MAX(occurred_at)` of the existing `PRIVATE_FILE_ERASED` rows, and writes the
 * matching reconciliation row; a repeat run over the same state counts nothing and
 * writes no second row claiming the same erasures. Repeating a file identifier
 * would rebuild the file index that erasure was meant to age out, so the row
 * carries an aggregate count and no identifier.
 */

/** The worker's own bounded timer handler (not an OS cron entry). */
export function createRetentionHandler(
  pool: Pool,
  options: RetentionOptions = {},
) {
  return async () => {
    try {
      const summary = await sweepRetention(pool, options);
      logger.info({
        event: 'retention.sweep.completed',
        batchId: summary.batchId,
        accessLog: summary.accessLog,
        auditEvents: summary.auditEvents,
        actionTokens: summary.actionTokens,
        deliverySecrets: summary.deliverySecrets,
        sessions: summary.sessions,
        identityAttempts: summary.identityAttempts,
        profilesClosed: summary.profilesClosed,
        filesErased: summary.filesErased,
        noop: summary.noop,
      });
    } catch {
      logger.error({ event: 'retention.sweep.failed' });
    }
  };
}
