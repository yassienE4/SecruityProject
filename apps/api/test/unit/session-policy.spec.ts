import { sessionCookie, sessionTiming } from '../../src/session-policy';

describe('browser session time and cookie policy', () => {
  const startedAt = 1_000_000;

  it('separates idle expiry, absolute expiry and sensitive freshness at exact boundaries', () => {
    expect(
      sessionTiming(startedAt, startedAt, startedAt + 299_999),
    ).toMatchObject({
      expired: false,
      fresh: true,
    });
    expect(
      sessionTiming(startedAt, startedAt, startedAt + 300_000),
    ).toMatchObject({
      expired: false,
      fresh: false,
    });
    expect(
      sessionTiming(startedAt, startedAt, startedAt + 1_799_999).expired,
    ).toBe(false);
    expect(
      sessionTiming(startedAt, startedAt, startedAt + 1_800_000).expired,
    ).toBe(true);
    expect(
      sessionTiming(startedAt, startedAt + 42_000_000, startedAt + 43_199_999)
        .expired,
    ).toBe(false);
    expect(
      sessionTiming(startedAt, startedAt + 42_000_000, startedAt + 43_200_000)
        .expired,
    ).toBe(true);
  });

  it('activity moves only idle expiry and never extends absolute expiry or freshness', () => {
    expect(
      sessionTiming(startedAt, startedAt + 1_000_000, startedAt + 1_000_001),
    ).toEqual({
      idleExpiresAt: 3_800_000,
      absoluteExpiresAt: 44_200_000,
      freshUntil: 1_300_000,
      expired: false,
      fresh: false,
    });
  });

  it('defines host-only HTTPS cookies without enabling production or weakening local HTTP', () => {
    expect(sessionCookie(true)).toEqual({
      name: '__Host-aegis-session',
      cookie: {
        secure: true,
        httpOnly: true,
        path: '/',
        sameSite: 'lax',
        maxAge: 1_800_000,
      },
    });
    expect(sessionCookie(false)).toEqual({
      name: 'aegis.local-session',
      cookie: {
        secure: false,
        httpOnly: true,
        path: '/',
        sameSite: 'lax',
        maxAge: 1_800_000,
      },
    });
  });
});
