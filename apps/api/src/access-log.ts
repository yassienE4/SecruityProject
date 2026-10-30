import type { Pool, PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import type { RouteClass } from './privacy-policy';

/**
 * The local access log.
 *
 * Entries are buffered in memory and written in one bounded batch, so recording a
 * request never adds a database round trip to the request path and never makes a
 * request fail because logging is unavailable. The buffer is bounded: if the
 * writer cannot keep up the oldest entries are dropped and a counter is exposed,
 * because an unbounded in-memory queue is a memory-exhaustion path of its own.
 *
 * What is recorded is deliberately thin: method, route class and instant. There
 * is no address, account, session, query string, path parameter or body, so the
 * log cannot become a shadow copy of the domain records it ages out.
 */
export const accessLogMaxBuffer = 500;

export type AccessLogEntry = {
  method: string;
  routeClass: RouteClass;
};

export class AccessLogRecorder {
  private buffer: AccessLogEntry[] = [];
  private dropped = 0;
  private writing = false;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  record(entry: AccessLogEntry) {
    if (this.closed) return;
    if (this.buffer.length >= accessLogMaxBuffer) {
      this.buffer.shift();
      this.dropped += 1;
    }
    this.buffer.push(entry);
  }

  get pending() {
    return this.buffer.length;
  }

  get droppedEntries() {
    return this.dropped;
  }

  /**
   * Write whatever is buffered. Best-effort: a logging failure must never surface
   * as a request failure or as an unhandled rejection, and the drop is visible
   * through `droppedEntries` rather than silent.
   */
  async flush(): Promise<number> {
    if (this.closed || this.writing || this.buffer.length === 0) return 0;
    const batch = this.buffer.splice(0, this.buffer.length);
    this.writing = true;
    try {
      const values: string[] = [];
      const parameters: unknown[] = [];
      batch.forEach((entry, index) => {
        const offset = index * 3;
        values.push(
          `($${offset + 1}::uuid,$${offset + 2},$${offset + 3},clock_timestamp())`,
        );
        parameters.push(randomUUID(), entry.method, entry.routeClass);
      });
      await this.pool.query(
        `INSERT INTO access_log(id, method, route_class, created_at)
         VALUES ${values.join(',')}`,
        parameters,
      );
      return batch.length;
    } catch {
      this.dropped += batch.length;
      return 0;
    } finally {
      this.writing = false;
    }
  }

  start(intervalMs = 2000) {
    if (this.closed || this.timer) return;
    this.timer = setInterval(() => void this.flush(), intervalMs);
    // Never hold the process open, and never keep a test suite alive.
    this.timer.unref?.();
  }

  /**
   * Stop only the periodic timer. Unlike `close`, recording still works and the
   * buffer still flushes, so a caller that needs a quiet window (an exact
   * retention boundary) does not silently disable the log for everything after
   * it in the same process.
   */
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async close() {
    this.closed = true;
    this.stop();
    await this.flush().catch(() => 0);
  }

  /**
   * Direct write, for a caller that already holds a transaction. The retention
   * sweep uses this so its own reclamation is recorded before rows are removed.
   */
  static async insert(
    client: Pick<PoolClient, 'query'>,
    entry: AccessLogEntry,
  ) {
    await client.query(
      `INSERT INTO access_log(id, method, route_class) VALUES ($1,$2,$3)`,
      [randomUUID(), entry.method, entry.routeClass],
    );
  }
}
