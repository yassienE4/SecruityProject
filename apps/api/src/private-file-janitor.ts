import type { Pool } from 'pg';
import {
  isValidStorageKey,
  privateFilesRoot,
  removeStoredPrivateFile,
  staleStoredKeys,
  type GuardResolver,
} from './private-file-store';
import { logger } from './logger';

/**
 * Bounded retention sweep for private intake artifacts.
 *
 * Two things are reclaimed, and only these:
 *   * receipts still PENDING/ERROR after `pendingHours`, plus rejected files
 *     after `rejectedHours` — quarantined or refused bytes are never retained
 *     as if they were accepted academic content;
 *   * volume artifacts with no receipt at all, which is what a crash between
 *     the exclusive create and the receipt commit leaves behind.
 *
 * The sweep is bounded (a fixed batch, `FOR UPDATE SKIP LOCKED`) so it cannot
 * hold a long lock or scan an unbounded directory, and each erasure is audited.
 * It never touches a CLEAN receipt: accepted content follows the retention
 * policy of the domain ticket that owns it.
 */
export const privateFileJanitorQueue = 'private_file.janitor';

export type JanitorOptions = {
  pendingHours: number;
  rejectedHours: number;
  /** Grace window before an artifact with no receipt is treated as a crash leftover. */
  orphanGraceMinutes: number;
  batch: number;
};

export const defaultJanitorOptions: JanitorOptions = {
  pendingHours: 24,
  rejectedHours: 168,
  orphanGraceMinutes: 30,
  batch: 200,
};

export async function sweepPrivateFiles(
  pool: Pool,
  resolver: GuardResolver,
  options: JanitorOptions = defaultJanitorOptions,
) {
  const root = privateFilesRoot(resolver);
  const client = await pool.connect();
  const erased: { id: string; status: string }[] = [];
  let orphans = 0;
  try {
    await client.query('BEGIN');
    const expired = await client.query<{
      id: string;
      storage_key: string;
      status: string;
    }>(
      `SELECT id, storage_key, status::text AS status FROM private_file
       WHERE deleted_at IS NULL AND (
         (status IN ('PENDING','ERROR') AND received_at < clock_timestamp() - make_interval(hours => $1))
         OR (status = 'REJECTED' AND received_at < clock_timestamp() - make_interval(hours => $2))
       )
       ORDER BY received_at
       LIMIT $3
       FOR UPDATE SKIP LOCKED`,
      [options.pendingHours, options.rejectedHours, options.batch],
    );
    for (const row of expired.rows) {
      if (isValidStorageKey(row.storage_key)) {
        try {
          removeStoredPrivateFile(root, row.storage_key);
        } catch {
          // A missing file still gets its receipt erased; the sweep is not
          // allowed to fail closed on an already-absent artifact.
        }
      }
      await client.query(
        `UPDATE private_file SET deleted_at = clock_timestamp()
         WHERE id = $1 AND deleted_at IS NULL`,
        [row.id],
      );
      await client.query(
        `INSERT INTO audit_event (id, action, target_id, correlation_id, outcome)
         VALUES (gen_random_uuid(), 'private_file.expired', $1, gen_random_uuid(), 'success')`,
        [row.id],
      );
      erased.push({ id: row.id, status: row.status });
    }
    const known = new Set(
      (
        await client.query<{ storage_key: string }>(
          'SELECT storage_key FROM private_file',
        )
      ).rows.map((row) => row.storage_key),
    );
    // Only artifacts older than the grace window are candidates: the bytes are
    // written before the receipt commits, so a younger key is an upload in
    // flight rather than a crash leftover.
    const stale = staleStoredKeys(
      root,
      options.orphanGraceMinutes * 60 * 1000,
      options.batch * 5,
    );
    for (const key of stale) {
      if (known.has(key)) continue;
      removeStoredPrivateFile(root, key);
      orphans += 1;
      await client.query(
        `INSERT INTO audit_event (id, action, correlation_id, outcome)
         VALUES (gen_random_uuid(), 'private_file.orphan.expired', gen_random_uuid(), 'success')`,
      );
    }
    await client.query('COMMIT');
    return { erased: erased.length, orphans, ...options };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function createJanitorHandler(
  pool: Pool,
  resolver: GuardResolver,
  options: JanitorOptions = defaultJanitorOptions,
) {
  return async () => {
    try {
      const result = await sweepPrivateFiles(pool, resolver, options);
      logger.info({ event: 'private_file.janitor.completed', ...result });
    } catch {
      logger.error({ event: 'private_file.janitor.failed' });
    }
  };
}
