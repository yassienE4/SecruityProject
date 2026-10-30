import { isIPv4, isIPv6 } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

/**
 * Trusted-proxy handling for the API behind the Caddy edge.
 *
 * Express' `trust proxy` setting is deliberately *not* used. It treats the
 * whole `X-Forwarded-For` chain as trustworthy, so a client able to reach the
 * API can prepend a forged hop. Two independent conditions must instead hold
 * before a client address is believed:
 *
 *   1. the TCP peer is one of the configured edge addresses (literal IP match,
 *      never a CIDR range, so `0.0.0.0/0` cannot be written by accident), and
 *   2. the request carries the per-deployment edge token, compared in constant
 *      time.
 *
 * On this machine the Next.js proxy and a local attacker share `127.0.0.1`, so
 * the peer condition alone cannot separate them; the token is what makes the
 * edge distinguishable from a client that merely claims to be the edge. Without
 * a configured token nothing is trusted (fail closed).
 *
 * Every client-address header is deleted on every request. The single
 * attestation header survives only when both conditions hold, so no later
 * handler can read a value the client supplied.
 */
const clientAddressHeader = 'x-aegis-client-address';
const edgeTokenHeader = 'x-aegis-edge-token';

/** Headers that describe the client address and must never survive untrusted. */
const spoofableHeaders = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'x-client-ip',
  'client-ip',
  'true-client-ip',
  'x-original-forwarded-for',
  'forwarded',
  'x-original-url',
  'x-rewrite-url',
] as const;

export type TrustedProxyConfiguration = {
  addresses: readonly string[];
  token: string | undefined;
};

function literal(value: string | undefined): string | undefined {
  // A zone identifier (`fe80::1%eth0`) is scope metadata, not a routable
  // client address, and would make two records of the "same" address compare
  // unequal in a throttle bucket. Optional whitespace is normal HTTP header
  // padding, not a second value, so it is stripped rather than rejected.
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed.includes('%')) return undefined;
  return isIPv4(trimmed) || isIPv6(trimmed) ? trimmed : undefined;
}

/** Parse a configured trusted-proxy list into literal IP addresses only. */
export function trustedProxyList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => literal(entry) !== undefined);
}

export function isTrustedPeer(
  peer: string | undefined,
  trusted: readonly string[],
) {
  return peer !== undefined && trusted.includes(peer);
}

function tokenMatches(expected: string | undefined, presented: unknown) {
  if (expected === undefined || expected.length === 0) return false;
  if (typeof presented !== 'string') return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(presented);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Decide the client address for this request. Pure so the rule can be tested
 * without an HTTP server. Returns `undefined` when the attested value exists but
 * cannot be used, so the caller falls back to the peer instead of inventing an
 * address.
 */
export function resolveClientAddress(input: {
  peer: string | undefined;
  address: unknown;
  token: unknown;
  trusted: TrustedProxyConfiguration;
}): string | undefined {
  const attested =
    isTrustedPeer(input.peer, input.trusted.addresses) &&
    tokenMatches(input.trusted.token, input.token);
  if (!attested) return input.peer;
  return (
    literal(typeof input.address === 'string' ? input.address : undefined) ??
    input.peer
  );
}

/**
 * Middleware installed before helmet, session and the throttles. It runs before
 * any controller, so `request.ip` is settled exactly once.
 */
export function trustedClientAddress(
  trusted: TrustedProxyConfiguration,
): RequestHandler {
  return (request: Request, _response: Response, next: NextFunction) => {
    // Docker and dual-stack listeners report IPv4 peers in mapped form.
    const peer = request.socket.remoteAddress?.replace(/^::ffff:/, '');
    const resolved = resolveClientAddress({
      peer,
      address: request.headers[clientAddressHeader],
      token: request.headers[edgeTokenHeader],
      trusted,
    });
    for (const header of spoofableHeaders) delete request.headers[header];
    delete request.headers[edgeTokenHeader];
    if (resolved !== undefined && resolved !== peer)
      request.headers[clientAddressHeader] = resolved;
    else delete request.headers[clientAddressHeader];
    // Express 5 exposes `ip` as a prototype getter driven by `trust proxy`
    // (which stays `false`, see create-app.ts). An own property shadows it with
    // the single value resolved here, so no later reader can re-derive a
    // different answer from a header.
    if (resolved !== undefined)
      Object.defineProperty(request, 'ip', {
        value: resolved,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    next();
  };
}
