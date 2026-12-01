// Real clamd handshake used by the integration runner.
//
// The official image starts `freshclam` and `clamd` from one entrypoint. On a
// warm signature volume freshclam can still be replacing the database while
// clamd is already loading it, so clamd answers `zVERSION` with the *previous*
// daily build. That is not a property of this application, but it would make a
// freshness gate reject a perfectly healthy run — or, worse, let a genuinely
// stale database look fine because nobody checked.
//
// So the runner does what an operator does: force a reload with the documented
// `zRELOAD` command and then require the daemon's own reported signature build
// time to be inside the same window the application enforces. If the database
// cannot be refreshed, the run fails with an explicit message instead of
// silently testing a stale engine.
import net from 'node:net';

/**
 * Parse `ClamAV 1.5.4/28168/Thu Oct 29 06:24:16 2026`.
 *
 * The stamp has no zone and is UTC, exactly as `parseVersionReply` in the API
 * treats it. Returns null for anything that is not that shape.
 */
export function parseClamdVersion(reply, now = new Date()) {
  const cleaned = String(reply ?? '')
    .replace(/\0+$/g, '')
    .trim();
  const match = /^ClamAV \d+\.\d+\.\d+(?:[-.\w]+)?\/(\d+)\/(.+)$/.exec(cleaned);
  if (!match) return null;
  const loadedAt = new Date(`${match[2].trim()} UTC`);
  if (Number.isNaN(loadedAt.getTime())) return null;
  return {
    engine: cleaned.split('/')[0],
    signatureVersion: match[1],
    loadedAt,
    ageHours: (now.getTime() - loadedAt.getTime()) / 3_600_000,
  };
}

/** One clamd command, terminated by the protocol's NUL byte. */
export function clamdCommand({ host, port, command, timeoutMs = 30000 }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host);
    const chunks = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`clamd ${command} timed out`));
    }, timeoutMs);
    const settle = (fn, value) => {
      clearTimeout(timer);
      socket.destroy();
      fn(value);
    };
    socket.on('error', (error) => settle(reject, error));
    socket.once('connect', () => socket.write(`${command}\u0000`));
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      if (chunk.includes(0))
        settle(
          resolve,
          Buffer.concat(chunks).toString('utf8').replace(/\0+$/, ''),
        );
    });
    socket.on('close', () => {
      if (chunks.length)
        settle(
          resolve,
          Buffer.concat(chunks).toString('utf8').replace(/\0+$/, ''),
        );
    });
  });
}

/**
 * Wait for the daemon to answer at all, then force a reload and wait until the
 * reported signature age is acceptable.
 *
 * The first answer is retried because a daemon that has just started, or that
 * is still reloading the database freshclam replaced, is slow or silent on the
 * command socket without its signatures being stale. Retrying only the
 * handshake cannot turn a stale database into an acceptable one: the age gate
 * below is still the single decision, and it is never skipped.
 *
 * Returns the parsed version on success and throws a message that names the
 * real cause (no answer, no reload, still stale) on failure.
 */
export async function awaitFreshSignatures({
  host = '127.0.0.1',
  port,
  maxSignatureAgeHours,
  attempts = 12,
  delayMs = 5000,
  readyAttempts = 12,
}) {
  let version = null;
  let unanswered = null;
  for (let attempt = 1; attempt <= readyAttempts && !version; attempt += 1) {
    try {
      version = parseClamdVersion(
        await clamdCommand({
          host,
          port,
          command: 'zVERSION',
          timeoutMs: 15000,
        }),
      );
    } catch (error) {
      unanswered = error instanceof Error ? error : new Error(String(error));
    }
    if (!version && attempt < readyAttempts)
      await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  if (!version)
    throw new Error(
      'ClamAV did not answer zVERSION with a recognisable reply' +
        (unanswered ? ` (${unanswered.message}).` : '.'),
    );
  if (version.ageHours <= maxSignatureAgeHours) return version;
  await clamdCommand({ host, port, command: 'zRELOAD', timeoutMs: 30000 });
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    const reloaded = parseClamdVersion(
      await clamdCommand({ host, port, command: 'zVERSION', timeoutMs: 15000 }),
    );
    if (reloaded && reloaded.ageHours <= maxSignatureAgeHours) return reloaded;
  }
  throw new Error(
    `ClamAV signature database is older than ${maxSignatureAgeHours}h and could not be refreshed; ` +
      `the daemon reports ${version.signatureVersion}, built ${version.loadedAt.toISOString()} ` +
      `(${version.ageHours.toFixed(1)}h old). ` +
      'The private-file specs require a current signature set, and freshclam cannot refresh ' +
      'past the newest database the vendor publishes (freshclam needs network access).',
  );
}
