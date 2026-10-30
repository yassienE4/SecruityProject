import { NextResponse, type NextRequest } from 'next/server';

/**
 * Content Security Policy and edge-context hardening for rendered pages.
 *
 * Next.js owns the CSP for documents because only it knows the per-request
 * nonce its own bootstrap scripts carry. The Caddy edge deliberately sets CSP
 * with `?` (set-if-absent), so exactly one policy reaches the browser for an
 * HTML page and the edge only supplies one for its own error pages.
 *
 * The policy is strict by default: no inline script without the request nonce,
 * no `unsafe-inline` for scripts, no third-party origins at all. Two documented
 * relaxations:
 *
 *   * `'unsafe-eval'` in development only — React uses `eval` to reconstruct
 *     server stacks in the browser. It is never present in a production build.
 *   * `style-src 'self' 'unsafe-inline'` — Next injects a small inline style
 *     block for layout measurements. Styles cannot execute script, so the
 *     risk is limited to exfiltration via CSS selectors on attacker-injected
 *     markup, which the framework's escaping already prevents.
 *
 * `upgrade-insecure-requests` is emitted only when the request actually arrived
 * over HTTPS (the edge forwards `X-Forwarded-Proto`). Emitting it on the plain
 * local origin would rewrite every asset URL to a scheme the fixture does not
 * serve.
 *
 * This file is the Next 16 "proxy" convention (the successor to
 * middleware.ts). It intentionally does not match `/api`: those responses are
 * either JSON from NestJS or an attachment download whose sandboxing policy is
 * owned by the API (`Content-Security-Policy: default-src 'none'; sandbox`),
 * and a second policy would weaken it.
 */
export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const development = process.env.NODE_ENV !== 'production';
  const secure =
    request.headers.get('x-forwarded-proto') === 'https' ||
    request.nextUrl.protocol === 'https:';
  const policy = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(secure ? ['upgrade-insecure-requests'] : []),
  ].join('; ');

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', policy);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', policy);
  return response;
}

export const config = {
  /**
   * Page and asset routes only. `/api/*` is excluded on purpose: see the note
   * above about the download sandbox policy.
   */
  matcher: ['/((?!api/).*)'],
};
