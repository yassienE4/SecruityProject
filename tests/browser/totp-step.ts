/**
 * The previous TOTP step. The service accepts exactly one step back, so a code
 * taken just before a 30-second boundary is two steps old on arrival over a slow
 * runner. Wait past the boundary first; the callers are synchronous.
 */
export function previousTotpStep() {
  const remaining = 30000 - (Date.now() % 30000);
  if (remaining < 3000)
    Atomics.wait(
      new Int32Array(new SharedArrayBuffer(4)),
      0,
      0,
      remaining + 50,
    );
  return Math.floor(Date.now() / 30000) - 1;
}
