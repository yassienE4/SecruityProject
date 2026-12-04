export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const routes = new Map([
  ['/api/health/live', 'GET'],
  ['/api/health/ready', 'GET'],
  ['/api/local-probe/csrf', 'GET'],
  ['/api/local-probe/echo', 'POST'],
  ['/api/auth/csrf', 'GET'],
  ['/api/auth/session', 'GET'],
  ['/api/auth/session-policy', 'GET'],
  ['/api/auth/password', 'POST'],
  ['/api/auth/enrollment', 'POST'],
  ['/api/auth/factor', 'POST'],
  ['/api/auth/logout', 'POST'],
  ['/api/auth/freshness', 'POST'],
  ['/api/auth/step-up', 'POST'],
  ['/api/activation', 'POST'],
  ['/api/invitations', 'POST'],
  ['/api/invitations/operator', 'POST'],
  ['/api/learning', 'GET'],
  ['/api/permission-probe/resources', 'GET'],
  ['/api/privileges', 'GET'],
  ['/api/privileges/requests', 'GET, POST'],
  ['/api/recovery/requests', 'GET, POST'],
  ['/api/recovery/complete', 'POST'],
  ['/api/security/notifications', 'GET'],
  ['/api/credentials/password-reset', 'POST'],
  ['/api/accounts/lifecycle/suspend', 'POST'],
  ['/api/accounts/lifecycle/close', 'POST'],
  ['/api/accounts/sessions/revoke-all', 'POST'],
  ['/api/accounts/sessions/revoke-all/target', 'POST'],
  ['/api/catalog', 'GET'],
  ['/api/announcements', 'GET, POST'],
  ['/api/announcements/managed', 'GET'],
  ['/api/assignments', 'GET, POST'],
  ['/api/assignments/managed', 'GET'],
  ['/api/memberships', 'GET'],
  ['/api/private-files', 'GET, POST'],
  ['/api/private-files/limits', 'GET'],
  ['/api/materials', 'GET, POST'],
  ['/api/materials/managed', 'GET'],
  ['/api/materials/uploads', 'GET'],
  ['/api/materials/limits', 'GET'],
  ['/api/materials/upload', 'POST'],
  ['/api/submissions', 'GET, POST'],
  ['/api/submissions/marking', 'GET'],
  ['/api/grades/assignments', 'GET'],
  ['/api/grades/results', 'GET'],
  ['/api/grades/approvals', 'GET'],
  ['/api/grades/drafts', 'POST'],
  ['/api/amendments', 'GET, POST'],
  ['/api/privacy/requests', 'GET, POST'],
  ['/api/privacy/profiles/discussion', 'POST'],
  ['/api/privacy/retention', 'GET'],
  ['/api/privacy/retention/extensions', 'POST'],
  ['/api/privacy/retention/run', 'POST'],
  ['/api/reports', 'GET'],
  ['/api/reports/assessment', 'GET'],
  ['/api/reports/exports', 'POST'],
]);

/**
 * The routes allowed to carry a request body larger than the default JSON cap.
 * Each is a documented bound shared with the parser and the controller, not an
 * escape hatch: 20 MiB of file plus 1 MiB of multipart framing. Nothing else in
 * this proxy may opt into it, and each entry is an exact path rather than a
 * prefix.
 */
const multipartRoutes = new Set([
  '/api/private-files',
  '/api/materials/upload',
  '/api/submissions',
]);
const multipartLimit = 21 * 1024 * 1024;
const jsonLimit = 16 * 1024;

/**
 * The only download disposition forms this proxy will relay.
 *
 * The backend is trusted, but relaying an upstream header verbatim is still an
 * authority transfer: a header shaped by upload metadata could otherwise pin a
 * name or add a second `filename*` the browser prefers. Both accepted forms are
 * `attachment` with a sanitized ASCII name, and the RFC 5987 form is only
 * accepted for that same ASCII fallback plus the percent-encoded UTF-8 variant.
 */
function allowedDisposition(disposition: string) {
  if (/[\r\n]/.test(disposition)) return false;
  if (disposition === 'attachment; filename="synthetic-resource.txt"')
    return true;
  // A generated report artifact is a server-named CSV: the only accepted shape is
  // an ASCII name with a `.csv` suffix and no second parameter at all. A caller
  // never chooses this name, so there is nothing here to sanitize *around* — the
  // form is refused outright if it is not the one the export route writes.
  if (/^attachment; filename="[A-Za-z0-9._-]{1,120}\.csv"$/.test(disposition))
    return true;
  // The RFC 5987 form is bound to exactly one value made of percent-encoded
  // octets and attr-chars. Excluding `;` and `"` is what stops a second
  // parameter (and therefore a second, browser-preferred filename) from riding
  // along inside an otherwise acceptable header.
  return /^attachment; filename="[A-Za-z0-9._ ()-]{1,120}\.pdf"; filename\*=UTF-8''[A-Za-z0-9%._~!$&'()*+,=:@/-]{1,600}$/.test(
    disposition,
  );
}

function privateHeaders() {
  return new Headers({
    'Cache-Control': 'private, no-store',
    Vary: 'Cookie, Origin',
  });
}

/**
 * Deployment-owned upstream and cookie mode. A release sets both values in its
 * container environment; neither can be influenced by a request.
 */
const apiBase = process.env.AEGIS_API_BASE ?? 'http://127.0.0.1:3001';

function sessionCookieName(url: URL) {
  // The release edge terminates TLS, so Next itself only ever sees HTTP.
  if (process.env.AEGIS_RELEASE === '1') return '__Host-aegis-session';
  if (url.protocol === 'https:') return '__Host-aegis-session';
  if (
    url.protocol === 'http:' &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  )
    return 'aegis.local-session';
  return null;
}

function allowedSetCookie(cookie: string, name: string) {
  const [pair, ...attributes] = cookie.split(';').map((part) => part.trim());
  if (!pair?.startsWith(`${name}=`)) return false;
  const normalized = new Map<string, string | undefined>();
  for (const attribute of attributes) {
    const separator = attribute.indexOf('=');
    const key = (separator < 0 ? attribute : attribute.slice(0, separator))
      .trim()
      .toLowerCase();
    if (normalized.has(key)) return false;
    normalized.set(
      key,
      separator < 0
        ? undefined
        : attribute
            .slice(separator + 1)
            .trim()
            .toLowerCase(),
    );
  }
  return (
    !normalized.has('domain') &&
    normalized.get('path') === '/' &&
    normalized.has('httponly') &&
    normalized.get('httponly') === undefined &&
    normalized.get('samesite') === 'strict' &&
    (name !== '__Host-aegis-session' ||
      (normalized.has('secure') && normalized.get('secure') === undefined))
  );
}

/**
 * Read a mutation body with a hard ceiling.
 *
 * The ceiling is chosen by route, not by the caller: only the multipart upload
 * route may exceed the JSON cap, and only up to the documented multipart bound.
 * A body that would exceed it is drained and refused before any byte reaches
 * the backend.
 */
async function mutationBody(request: Request, limit: number) {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const length = Number(declared);
    if (!Number.isSafeInteger(length) || length < 0 || length > limit) {
      await request.body?.cancel();
      return null;
    }
  }
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(chunk.value);
    }
    const body = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return body;
  } finally {
    reader.releaseLock();
  }
}

/**
 * The edge's client-address attestation.
 *
 * The edge sets both headers on every request it proxies. Next is *not* a trust
 * boundary: it forwards the pair only when the presented token matches this
 * deployment's secret, so a process that reaches Next directly (or a browser
 * that somehow sets the headers itself) cannot make Nest believe an address it
 * did not observe. Without the token the pair is dropped entirely and Nest
 * falls back to the TCP peer.
 */
function edgeAttestation(request: Request): Record<string, string> {
  const secret = process.env.AEGIS_EDGE_TOKEN;
  const presented = request.headers.get('x-aegis-edge-token');
  const address = request.headers.get('x-aegis-client-address');
  if (!secret || !presented || presented !== secret || !address) return {};
  return {
    // Re-present the *configured* secret, not the client-supplied string, so a
    // timing-equivalent forgery cannot be replayed upstream either.
    'x-aegis-edge-token': secret,
    'x-aegis-client-address': address,
  };
}

async function proxy(request: Request) {
  const url = new URL(request.url);
  const headers = privateHeaders();
  const methods =
    routes.get(url.pathname) ??
    (/^\/api\/private-files\/[0-9a-f-]{36}(\/download)?$/.test(url.pathname)
      ? 'GET'
      : undefined) ??
    (/^\/api\/permission-probe\/resources\/[0-9a-f-]{36}(\/download)?$/.test(
      url.pathname,
    )
      ? 'GET'
      : undefined) ??
    (/^\/api\/permission-probe\/resources\/[0-9a-f-]{36}\/draft$/.test(
      url.pathname,
    )
      ? 'POST'
      : undefined) ??
    (/^\/api\/privileges\/requests\/[0-9a-f-]{36}\/decision$/.test(url.pathname)
      ? 'POST'
      : undefined) ??
    (/^\/api\/recovery\/requests\/[0-9a-f-]{36}\/decision$/.test(url.pathname)
      ? 'POST'
      : undefined) ??
    (/^\/api\/catalog\/(organizations|terms|courses|offerings)$/.test(
      url.pathname,
    )
      ? 'POST'
      : undefined) ??
    (/^\/api\/catalog\/(organizations|terms|courses|offerings)\/[0-9a-f-]{36}\/update$/.test(
      url.pathname,
    )
      ? 'POST'
      : undefined) ??
    (/^\/api\/catalog\/offerings\/[0-9a-f-]{36}\/lifecycle$/.test(url.pathname)
      ? 'POST'
      : undefined) ??
    (/^\/api\/announcements$/.test(url.pathname) ? 'POST' : undefined) ??
    (/^\/api\/announcements\/[0-9a-f-]{36}$/.test(url.pathname)
      ? 'GET'
      : undefined) ??
    (/^\/api\/announcements\/[0-9a-f-]{36}\/(update|publish|retire)$/.test(
      url.pathname,
    )
      ? 'POST'
      : undefined) ??
    (/^\/api\/materials\/[0-9a-f-]{36}$/.test(url.pathname)
      ? 'GET'
      : undefined) ??
    (/^\/api\/materials\/[0-9a-f-]{36}\/download$/.test(url.pathname)
      ? 'GET'
      : undefined) ??
    (/^\/api\/materials\/[0-9a-f-]{36}\/(update|publish|retire)$/.test(
      url.pathname,
    )
      ? 'POST'
      : undefined) ??
    (/^\/api\/memberships\/offerings\/[0-9a-f-]{36}$/.test(url.pathname)
      ? 'GET'
      : undefined) ??
    (/^\/api\/memberships\/offerings\/[0-9a-f-]{36}\/enrollments$/.test(
      url.pathname,
    )
      ? 'POST'
      : undefined) ??
    (/^\/api\/memberships\/offerings\/[0-9a-f-]{36}\/enrollments\/[0-9a-f-]{36}\/withdraw$/.test(
      url.pathname,
    )
      ? 'POST'
      : undefined) ??
    (/^\/api\/memberships\/offerings\/[0-9a-f-]{36}\/teaching$/.test(
      url.pathname,
    )
      ? 'POST'
      : undefined) ??
    (/^\/api\/memberships\/offerings\/[0-9a-f-]{36}\/teaching\/[0-9a-f-]{36}\/revoke$/.test(
      url.pathname,
    )
      ? 'POST'
      : undefined) ??
    (/^\/api\/submissions\/[0-9a-f-]{36}$/.test(url.pathname)
      ? 'GET'
      : undefined) ??
    (/^\/api\/grades\/assignments\/[0-9a-f-]{36}$/.test(url.pathname)
      ? 'GET'
      : undefined) ??
    (/^\/api\/grades\/drafts\/[0-9a-f-]{36}\/(update|confirm|approve|publish)$/.test(
      url.pathname,
    )
      ? 'POST'
      : undefined) ??
    (/^\/api\/amendments\/[0-9a-f-]{36}$/.test(url.pathname)
      ? 'GET'
      : undefined) ??
    (/^\/api\/amendments\/[0-9a-f-]{36}\/decision$/.test(url.pathname)
      ? 'POST'
      : undefined) ??
    (/^\/api\/privacy\/requests\/[0-9a-f-]{36}\/(decision|complete)$/.test(
      url.pathname,
    )
      ? 'POST'
      : undefined) ??
    (/^\/api\/reports\/aggregate\/[0-9a-f-]{36}$/.test(url.pathname)
      ? 'GET'
      : undefined) ??
    (/^\/api\/reports\/exports\/[0-9a-f-]{36}\/download$/.test(url.pathname)
      ? 'GET'
      : undefined) ??
    (/^\/api\/assignments\/[0-9a-f-]{36}$/.test(url.pathname)
      ? 'GET'
      : undefined) ??
    (/^\/api\/assignments\/[0-9a-f-]{36}\/update$/.test(url.pathname)
      ? 'POST'
      : undefined) ??
    (/^\/api\/assignments\/[0-9a-f-]{36}\/extensions$/.test(url.pathname)
      ? 'POST'
      : undefined) ??
    (/^\/api\/assignments\/[0-9a-f-]{36}\/extensions\/[0-9a-f-]{36}\/update$/.test(
      url.pathname,
    )
      ? 'POST'
      : undefined);
  if (!methods)
    return Response.json({ status: 'not-found' }, { status: 404, headers });
  if (!methods.split(', ').includes(request.method)) {
    headers.set('Allow', methods);
    return Response.json(
      { status: 'method-not-allowed' },
      { status: 405, headers },
    );
  }
  const method = request.method;
  const cookieName = sessionCookieName(url);
  if (!cookieName)
    return Response.json({ status: 'rejected' }, { status: 400, headers });

  const forwarded = new Headers();
  // user-agent feeds the session device binding (SRS M06-05).
  for (const name of ['content-type', 'origin', 'x-csrf-token', 'user-agent']) {
    const value = request.headers.get(name);
    if (value !== null) forwarded.set(name, value);
  }
  for (const [name, value] of Object.entries(edgeAttestation(request)))
    forwarded.set(name, value);
  const cookies = (request.headers.get('cookie') ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${cookieName}=`));
  if (cookies.length > 1)
    return Response.json({ status: 'rejected' }, { status: 400, headers });
  if (cookies[0]) forwarded.set('Cookie', cookies[0]);

  try {
    const body =
      method === 'POST'
        ? await mutationBody(
            request,
            multipartRoutes.has(url.pathname) ? multipartLimit : jsonLimit,
          )
        : undefined;
    if (body === null)
      return Response.json(
        { status: 'request-rejected' },
        { status: 413, headers },
      );
    const upstream = await fetch(`${apiBase}${url.pathname}${url.search}`, {
      method,
      headers: forwarded,
      body,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
    });
    if (upstream.status >= 300 && upstream.status < 400) {
      await upstream.body?.cancel();
      throw new Error('Unexpected upstream redirect');
    }
    const contentType = upstream.headers.get('content-type');
    if (contentType) headers.set('Content-Type', contentType);
    const disposition = upstream.headers.get('content-disposition');
    if (disposition && allowedDisposition(disposition))
      headers.set('Content-Disposition', disposition);
    if (upstream.headers.get('x-content-type-options') === 'nosniff')
      headers.set('X-Content-Type-Options', 'nosniff');
    for (const cookie of upstream.headers.getSetCookie()) {
      if (allowedSetCookie(cookie, cookieName))
        headers.append('Set-Cookie', cookie);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch {
    return Response.json({ status: 'unavailable' }, { status: 502, headers });
  }
}

export {
  proxy as GET,
  proxy as POST,
  proxy as PUT,
  proxy as PATCH,
  proxy as DELETE,
  proxy as HEAD,
  proxy as OPTIONS,
};
