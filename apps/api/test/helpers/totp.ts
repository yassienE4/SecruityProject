/**
 * The previous TOTP step, so a later check in the same test can use the current
 * one. The service accepts exactly one step back, so a code taken just before a
 * 30-second boundary would be two steps old on arrival. Wait past the boundary.
 */
export async function previousTotpEpoch() {
  const remaining = 30000 - (Date.now() % 30000);
  if (remaining < 3000)
    await new Promise((resolve) => setTimeout(resolve, remaining + 50));
  return (Math.floor(Date.now() / 30000) - 1) * 30;
}
