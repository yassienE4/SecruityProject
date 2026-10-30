/**
 * Isolated ClamAV adapter.
 *
 * The wire protocol is delegated to the `clamdjs` client (documented clamd
 * `zVERSION`/`zINSTREAM` exchange) rather than re-implemented here. What this
 * module owns is the security decision: a bounded deadline, closed-form reply
 * parsing, and signature freshness. Any missing scanner, unparseable reply,
 * truncated stream, timeout, stale database or unexpected engine answer is an
 * `unavailable` verdict, and callers must treat that as a refusal — never as a
 * clean result.
 *
 * Uploaded bytes are streamed from memory to the scanner. No upload content
 * reaches a command line, an external argv, or a filename chosen by an external
 * program.
 */

export type ScanVerdict =
  | { kind: 'clean'; engine: string; signatureVersion: string }
  | {
      kind: 'infected';
      signature: string;
      engine: string;
      signatureVersion: string;
    }
  | {
      kind: 'unavailable';
      reason:
        | 'scanner-unavailable'
        | 'scan-timeout'
        | 'scan-error'
        | 'stale-signatures'
        | 'hash-mismatch'
        | 'storage-missing';
    };

export type ScannerConfiguration = {
  host: string;
  port: number;
  /** Maximum accepted age of the loaded signature database. */
  maxSignatureAgeHours: number;
  /** Connect + write + read deadline for one exchange. */
  timeoutMs: number;
};

type ClamdClient = {
  scanBuffer(
    buffer: Buffer,
    timeout?: number,
    chunkSize?: number,
  ): Promise<string>;
};

type ClamdModule = {
  createScanner(host: string, port: number): ClamdClient;
  version(host: string, port: number, timeout?: number): Promise<string>;
};

const engineVersion = /^ClamAV \d+\.\d+\.\d+(?:[-.\w]+)?\//;

/**
 * Parse `zVERSION` (`ClamAV 1.5.4/28168/Thu Oct 29 06:00:00 2026`).
 *
 * The third field is the signature build timestamp reported by the daemon.
 * Parsing it locally is what lets a stale database fail closed instead of the
 * application inventing freshness from a container start time.
 */
export function parseVersionReply(reply: string, now = new Date()) {
  const cleaned = reply.replace(/\0+$/g, '').trim();
  if (!engineVersion.test(cleaned)) return null;
  const [engine, signatureVersion, ...rest] = cleaned.split('/');
  // clamd prints the signature build stamp without a zone; it is UTC. Parsing
  // it as local time would let a host time-zone offset mask a stale database.
  const stamp = rest.join('/').trim();
  const loadedAt = new Date(`${stamp} UTC`);
  if (!stamp || Number.isNaN(loadedAt.getTime())) return null;
  return {
    engine: engine!,
    signatureVersion: signatureVersion!,
    loadedAt,
    ageHours: (now.getTime() - loadedAt.getTime()) / 3_600_000,
  };
}

/** Parse only the closed INSTREAM reply forms; anything else is an error. */
export function parseScanReply(
  reply: string,
):
  | { kind: 'clean' }
  | { kind: 'infected'; signature: string }
  | { kind: 'unrecognised' } {
  const cleaned = reply.replace(/\0+$/g, '').trim();
  if (cleaned === 'stream: OK') return { kind: 'clean' };
  const found = /^stream: (.+) FOUND$/.exec(cleaned);
  if (found) return { kind: 'infected', signature: found[1]!.trim() };
  return { kind: 'unrecognised' };
}

/**
 * Race a client promise against a hard deadline. The underlying client has its
 * own socket timeout; this guard makes the *application* deadline authoritative
 * so a stalled daemon cannot pin a worker slot. The scanner container is
 * additionally configured with a server-side `ReadTimeout` so the abandoned
 * socket is closed by ClamAV rather than lingering.
 */
export function withDeadline<T>(
  work: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Error,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), timeoutMs);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error('scan-error'));
      },
    );
  });
}

export class ClamAvScanner {
  constructor(
    private readonly configuration: ScannerConfiguration,
    private readonly client: ClamdModule = require('clamdjs') as ClamdModule,
  ) {}

  /** Liveness + signature freshness. Never a clean verdict by itself. */
  async inspect(): Promise<
    | { ok: true; engine: string; signatureVersion: string; ageHours: number }
    | {
        ok: false;
        reason: 'scanner-unavailable' | 'stale-signatures' | 'scan-error';
      }
  > {
    let reply: string;
    try {
      reply = await withDeadline(
        this.client.version(
          this.configuration.host,
          this.configuration.port,
          this.configuration.timeoutMs,
        ),
        this.configuration.timeoutMs,
        () => new Error('scan-timeout'),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      return {
        ok: false,
        reason:
          message === 'scan-timeout' ? 'scan-error' : 'scanner-unavailable',
      };
    }
    const parsed = parseVersionReply(reply);
    if (!parsed) return { ok: false, reason: 'scan-error' };
    if (parsed.ageHours > this.configuration.maxSignatureAgeHours)
      return { ok: false, reason: 'stale-signatures' };
    // A future-dated database is equally untrustworthy: it would hide a stale
    // local clock behind an apparently fresh signature set.
    if (parsed.ageHours < -1) return { ok: false, reason: 'scan-error' };
    return {
      ok: true,
      engine: parsed.engine,
      signatureVersion: parsed.signatureVersion,
      ageHours: parsed.ageHours,
    };
  }

  /**
   * Scan exactly the supplied bytes. Freshness is checked first so an outage or
   * a stale database cannot be masked by a clean signature reply.
   */
  async scan(
    bytes: Uint8Array,
    readiness = this.inspect(),
  ): Promise<ScanVerdict> {
    const available = await readiness;
    if (!available.ok) return { kind: 'unavailable', reason: available.reason };
    let reply: string;
    try {
      reply = await withDeadline(
        this.client
          .createScanner(this.configuration.host, this.configuration.port)
          .scanBuffer(Buffer.from(bytes), this.configuration.timeoutMs),
        this.configuration.timeoutMs,
        () => new Error('scan-timeout'),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      return {
        kind: 'unavailable',
        reason:
          message === 'scan-timeout' ? 'scan-timeout' : 'scanner-unavailable',
      };
    }
    const parsed = parseScanReply(reply);
    if (parsed.kind === 'clean')
      return {
        kind: 'clean',
        engine: available.engine,
        signatureVersion: available.signatureVersion,
      };
    if (parsed.kind === 'infected')
      return {
        kind: 'infected',
        signature: parsed.signature,
        engine: available.engine,
        signatureVersion: available.signatureVersion,
      };
    return { kind: 'unavailable', reason: 'scan-error' };
  }
}

/**
 * Resolve the scanner configuration. An unconfigured scanner is not a degraded
 * pass: it is reported as unavailable so every private file stays PENDING/ERROR
 * rather than becoming downloadable without a scan.
 */
export function scannerFromEnvironment(environment: {
  AEGIS_CLAMD_HOST?: string;
  AEGIS_CLAMD_PORT?: number;
  AEGIS_CLAMD_MAX_SIGNATURE_AGE_HOURS?: number;
}): ClamAvScanner | null {
  if (!environment.AEGIS_CLAMD_HOST || !environment.AEGIS_CLAMD_PORT)
    return null;
  return new ClamAvScanner({
    host: environment.AEGIS_CLAMD_HOST,
    port: environment.AEGIS_CLAMD_PORT,
    maxSignatureAgeHours: environment.AEGIS_CLAMD_MAX_SIGNATURE_AGE_HOURS ?? 48,
    timeoutMs: 25000,
  });
}
