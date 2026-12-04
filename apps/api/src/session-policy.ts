import type { CookieOptions } from 'express-session';

export const idleTimeout = 15 * 60 * 1000;
export const absoluteTimeout = 8 * 60 * 60 * 1000;
const freshnessTimeout = 5 * 60 * 1000;

export function sessionTiming(
  startedAt: number,
  lastActivityAt: number,
  now: number,
) {
  const absoluteExpiresAt = startedAt + absoluteTimeout;
  const idleExpiresAt = Math.min(
    lastActivityAt + idleTimeout,
    absoluteExpiresAt,
  );
  const freshUntil = startedAt + freshnessTimeout;
  const expired = now >= idleExpiresAt;
  return {
    idleExpiresAt,
    absoluteExpiresAt,
    freshUntil,
    expired,
    fresh: !expired && now < freshUntil,
  };
}

export function sessionCookie(https: boolean) {
  return {
    name: https ? '__Host-aegis-session' : 'aegis.local-session',
    cookie: {
      secure: https,
      httpOnly: true,
      path: '/',
      sameSite: 'strict',
      maxAge: idleTimeout,
    } satisfies CookieOptions,
  };
}
