import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { GET, POST, PUT } from '../app/api/[...path]/route';
import { AccountRequestError, accountRequest } from '../app/account-request';

afterEach(() => mock.restoreAll());

test('privilege workflow forwards immutable payloads without exposing a bootstrap route', async () => {
  const requestId = '10000000-0000-4000-8000-000000000001';
  const payload = JSON.stringify({
    decision: 'APPROVE',
    expectedVersion: '1',
    policyVersion: '1',
  });
  mockFetch(async (input, options) => {
    assert.equal(
      input,
      `http://127.0.0.1:3001/api/privileges/requests/${requestId}/decision`,
    );
    assert.equal(await new Response(options.body).text(), payload);
    return Response.json({ status: 'APPROVED' }, { status: 201 });
  });
  const response = await POST(
    new Request(
      `http://localhost:3000/api/privileges/requests/${requestId}/decision`,
      {
        method: 'POST',
        body: payload,
      },
    ),
  );
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(
    (
      await POST(
        new Request('http://localhost:3000/api/privileges/bootstrap', {
          method: 'POST',
        }),
      )
    ).status,
    404,
  );
});

test('recovery and lifecycle workflows stay behind the fixed allowlist', async () => {
  const requestId = '20000000-0000-4000-8000-000000000001';
  const forwarded: string[] = [];
  mockFetch(async (input) => {
    forwarded.push(String(input));
    return Response.json({ status: 'recorded' }, { status: 201 });
  });
  for (const [handler, url] of [
    [POST, 'http://localhost:3000/api/recovery/requests'],
    [POST, `http://localhost:3000/api/recovery/requests/${requestId}/decision`],
    [POST, 'http://localhost:3000/api/recovery/complete'],
    [POST, 'http://localhost:3000/api/credentials/password-reset'],
    [POST, 'http://localhost:3000/api/accounts/lifecycle/suspend'],
    [POST, 'http://localhost:3000/api/accounts/lifecycle/close'],
    [POST, 'http://localhost:3000/api/accounts/sessions/revoke-all'],
    [POST, 'http://localhost:3000/api/accounts/sessions/revoke-all/target'],
  ] as const) {
    const response = await handler(new Request(url, { method: 'POST' }));
    assert.equal(response.status, 201, url);
  }
  const queue = await GET(
    new Request('http://localhost:3000/api/recovery/requests'),
  );
  assert.equal(queue.status, 201);
  assert.deepEqual(forwarded, [
    'http://127.0.0.1:3001/api/recovery/requests',
    `http://127.0.0.1:3001/api/recovery/requests/${requestId}/decision`,
    'http://127.0.0.1:3001/api/recovery/complete',
    'http://127.0.0.1:3001/api/credentials/password-reset',
    'http://127.0.0.1:3001/api/accounts/lifecycle/suspend',
    'http://127.0.0.1:3001/api/accounts/lifecycle/close',
    'http://127.0.0.1:3001/api/accounts/sessions/revoke-all',
    'http://127.0.0.1:3001/api/accounts/sessions/revoke-all/target',
    'http://127.0.0.1:3001/api/recovery/requests',
  ]);
  // Only the exact decision shape is a route; a neighbouring path is not.
  for (const path of [
    '/api/recovery/requests/not-a-uuid/decision',
    `/api/recovery/requests/${requestId}/decision/extra`,
    `/api/recovery/requests/${requestId}`,
    '/api/recovery/requests/../accounts/lifecycle/close',
    '/api/accounts/sessions/revoke-all/other',
  ]) {
    for (const handler of [GET, POST]) {
      const response = await handler(
        new Request(`http://localhost:3000${path}`, { method: 'POST' }),
      );
      assert.ok(
        response.status === 404 || response.status === 405,
        `${path} must not be forwarded`,
      );
    }
  }
  assert.equal(forwarded.length, 9);
});

test('notification delivery status is a fixed, read-only proxy route', async () => {
  const forwarded: string[] = [];
  mockFetch(async (input) => {
    forwarded.push(String(input));
    return Response.json({ items: [], counts: {}, canRetry: false });
  });
  const read = await GET(
    new Request(
      'http://localhost:3000/api/security/notifications?limit=5&cursor=abc',
    ),
  );
  assert.equal(read.status, 200);
  assert.equal(read.headers.get('cache-control'), 'private, no-store');
  // The only accepted method is GET: no send, retry, resend or reveal route
  // exists to be forwarded even if a caller invents one.
  for (const handler of [POST, PUT]) {
    const response = await handler(
      new Request('http://localhost:3000/api/security/notifications', {
        method: handler === POST ? 'POST' : 'PUT',
      }),
    );
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'GET');
  }
  for (const path of [
    '/api/security/notifications/send',
    '/api/security/notifications/retry',
    '/api/security/notifications/10000000-0000-4000-8000-000000000001',
    '/api/security/notifications/10000000-0000-4000-8000-000000000001/reveal',
  ]) {
    assert.equal(
      (await GET(new Request(`http://localhost:3000${path}`))).status,
      404,
      path,
    );
  }
  assert.deepEqual(forwarded, [
    'http://127.0.0.1:3001/api/security/notifications?limit=5&cursor=abc',
  ]);
});

test('preserves scoped filters and cursors rather than broadening upstream queries', async () => {
  const query =
    '?kind=grade&offeringId=10000000-0000-4000-8000-000000000001&limit=1&after=10000000-0000-4000-8000-000000000002';
  mockFetch(async (input) => {
    assert.equal(
      input,
      `http://127.0.0.1:3001/api/permission-probe/resources${query}`,
    );
    return Response.json({ items: [], total: 0 });
  });
  const response = await GET(
    new Request(`http://localhost:3000/api/permission-probe/resources${query}`),
  );
  assert.equal(response.status, 200);
});

function mockFetch(
  implementation: (
    input: Parameters<typeof fetch>[0],
    options: RequestInit,
  ) => Promise<Response>,
) {
  return mock.method(
    globalThis,
    'fetch',
    (input: Parameters<typeof fetch>[0], options: RequestInit = {}) =>
      implementation(input, options),
  );
}

test('forwards only intended local session and mutation headers to fixed loopback', async () => {
  const fetchMock = mockFetch(async (input, options) => {
    assert.equal(input, 'http://127.0.0.1:3001/api/auth/factor');
    assert.equal(options.method, 'POST');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'manual');
    assert.deepEqual(Object.fromEntries(new Headers(options.headers)), {
      'content-type': 'application/json',
      cookie: 'aegis.local-session=synthetic',
      origin: 'http://127.0.0.1:3000',
      'x-csrf-token': 'synthetic-csrf',
    });
    assert.equal(await new Response(options.body).text(), '{"code":"123456"}');
    return Response.json({ status: 'authenticated' }, { status: 201 });
  });
  const response = await POST(
    new Request('http://127.0.0.1:3000/api/auth/factor', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie:
          'unrelated=private; aegis.local-session=synthetic; __Host-aegis-session=wrong',
        Origin: 'http://127.0.0.1:3000',
        'x-csrf-token': 'synthetic-csrf',
        Authorization: 'Bearer never-forward',
        Host: 'attacker.invalid',
        'x-forwarded-host': 'attacker.invalid',
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '192.0.2.1',
        'x-arbitrary': 'never-forward',
      },
      body: '{"code":"123456"}',
    }),
  );
  assert.equal(response.status, 201);
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
});

test('HTTPS forwards only the host-prefixed cookie', async () => {
  mockFetch(async (_input, options) => {
    assert.equal(
      new Headers(options.headers).get('cookie'),
      '__Host-aegis-session=synthetic',
    );
    return Response.json({ status: 'authenticated' });
  });
  await GET(
    new Request('https://example.invalid/api/auth/session', {
      headers: {
        Cookie: 'aegis.local-session=wrong; __Host-aegis-session=synthetic',
      },
    }),
  );
});

test('rejects oversized mutation bodies before buffering or forwarding them', async () => {
  const fetchMock = mock.method(globalThis, 'fetch', async () =>
    Response.json({ status: 'unexpected' }),
  );
  const response = await POST(
    new Request('http://127.0.0.1:3000/api/auth/password', {
      method: 'POST',
      body: 'x'.repeat(16 * 1024 + 1),
    }),
  );
  assert.equal(response.status, 413);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('anonymous requests do not forward other cookies or invent origin or CSRF', async () => {
  mockFetch(async (_input, options) => {
    assert.deepEqual(Object.fromEntries(new Headers(options.headers)), {});
    return Response.json({ csrfToken: 'synthetic' });
  });
  await GET(
    new Request('http://localhost:3000/api/auth/csrf', {
      headers: { Cookie: 'unrelated=private' },
    }),
  );
});

test('rejects unknown paths, unsupported methods, duplicate session cookies and nonlocal HTTP', async () => {
  const fetchMock = mock.method(globalThis, 'fetch', async () => {
    throw new Error('Must not contact upstream');
  });
  for (const [handler, request, expected] of [
    [GET, new Request('http://localhost:3000/api/arbitrary'), 404],
    [
      PUT,
      new Request('http://localhost:3000/api/auth/password', { method: 'PUT' }),
      405,
    ],
    [GET, new Request('http://localhost:3000/api/auth/logout'), 405],
    [
      GET,
      new Request('http://localhost:3000/api/auth/session', {
        headers: {
          Cookie: 'aegis.local-session=first; aegis.local-session=second',
        },
      }),
      400,
    ],
    [GET, new Request('http://example.invalid/api/auth/session'), 400],
  ] as const) {
    const response = await handler(request);
    assert.equal(response.status, expected);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('forwards only the allowlisted catalog routes and rejects others', async () => {
  const offeringId = '10000000-0000-4000-8000-000000000001';
  const seen: string[] = [];
  mockFetch(async (input) => {
    seen.push(String(input));
    return Response.json({ status: 'created' }, { status: 201 });
  });
  const allowed: readonly (readonly [string, string])[] = [
    ['GET', '/api/catalog'],
    ['POST', '/api/catalog/organizations'],
    ['POST', `/api/catalog/organizations/${offeringId}/update`],
    ['POST', '/api/catalog/terms'],
    ['POST', `/api/catalog/terms/${offeringId}/update`],
    ['POST', '/api/catalog/courses'],
    ['POST', `/api/catalog/courses/${offeringId}/update`],
    ['POST', '/api/catalog/offerings'],
    ['POST', `/api/catalog/offerings/${offeringId}/update`],
    ['POST', `/api/catalog/offerings/${offeringId}/lifecycle`],
  ];
  for (const [method, path] of allowed) {
    const response =
      method === 'GET'
        ? await GET(new Request(`http://127.0.0.1:3000${path}`))
        : await POST(
            new Request(`http://127.0.0.1:3000${path}`, {
              method,
              body: '{}',
            }),
          );
    assert.equal(response.status, 201, `${method} ${path}`);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  assert.equal(seen.length, allowed.length);
  assert.equal(seen[0], 'http://127.0.0.1:3001/api/catalog');
  // Term lifecycle and arbitrary catalog sub-resources are not routable.
  const rejected: readonly (readonly [string, string])[] = [
    ['POST', `/api/catalog/terms/${offeringId}/lifecycle`],
    ['POST', `/api/catalog/organizations/${offeringId}/archive`],
    ['POST', `/api/catalog/${offeringId}`],
    ['DELETE', `/api/catalog/offerings/${offeringId}`],
  ];
  for (const [method, path] of rejected) {
    const forwardedBefore = seen.length;
    const response =
      method === 'DELETE'
        ? await PUT(new Request(`http://127.0.0.1:3000${path}`, { method }))
        : await POST(
            new Request(`http://127.0.0.1:3000${path}`, {
              method,
              body: '{}',
            }),
          );
    assert.ok(response.status === 404 || response.status === 405, path);
    assert.equal(seen.length, forwardedBefore, path);
  }
});

test('forwards only the allowlisted announcement routes and rejects others', async () => {
  const id = '10000000-0000-4000-8000-000000000001';
  const seen: string[] = [];
  mockFetch(async (input) => {
    seen.push(String(input));
    return Response.json({ status: 'created' }, { status: 201 });
  });
  const allowed: readonly (readonly [string, string])[] = [
    ['GET', '/api/announcements'],
    ['POST', '/api/announcements'],
    ['GET', '/api/announcements/managed'],
    ['GET', `/api/announcements/${id}`],
    ['POST', `/api/announcements/${id}/update`],
    ['POST', `/api/announcements/${id}/publish`],
    ['POST', `/api/announcements/${id}/retire`],
  ];
  for (const [method, path] of allowed) {
    const response =
      method === 'GET'
        ? await GET(new Request(`http://127.0.0.1:3000${path}`))
        : await POST(
            new Request(`http://127.0.0.1:3000${path}`, {
              method,
              body: '{}',
            }),
          );
    assert.equal(response.status, 201, `${method} ${path}`);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  assert.equal(seen.length, allowed.length);
  // Deletion, a generic sub-resource and a broadcast route are not routable.
  for (const [method, path] of [
    ['DELETE', `/api/announcements/${id}`],
    ['POST', `/api/announcements/${id}/delete`],
    ['POST', `/api/announcements/${id}/recipients`],
    ['POST', '/api/announcements/email'],
    ['GET', `/api/announcements/${id}/audit`],
  ] as const) {
    const forwardedBefore = seen.length;
    const response =
      method === 'DELETE'
        ? await PUT(new Request(`http://127.0.0.1:3000${path}`, { method }))
        : method === 'GET'
          ? await GET(new Request(`http://127.0.0.1:3000${path}`))
          : await POST(
              new Request(`http://127.0.0.1:3000${path}`, {
                method,
                body: '{}',
              }),
            );
    assert.ok(response.status === 404 || response.status === 405, path);
    assert.equal(seen.length, forwardedBefore, path);
  }
});

test('forwards only the allowlisted membership routes and rejects others', async () => {
  const offeringId = '10000000-0000-4000-8000-000000000001';
  const enrollmentId = '10000000-0000-4000-8000-000000000002';
  const seen: string[] = [];
  mockFetch(async (input) => {
    seen.push(String(input));
    return Response.json({ status: 'accepted' }, { status: 201 });
  });
  const allowed: readonly (readonly [string, string])[] = [
    ['GET', '/api/memberships'],
    ['GET', `/api/memberships/offerings/${offeringId}`],
    ['POST', `/api/memberships/offerings/${offeringId}/enrollments`],
    [
      'POST',
      `/api/memberships/offerings/${offeringId}/enrollments/${enrollmentId}/withdraw`,
    ],
    ['POST', `/api/memberships/offerings/${offeringId}/teaching`],
    [
      'POST',
      `/api/memberships/offerings/${offeringId}/teaching/${enrollmentId}/revoke`,
    ],
  ];
  for (const [method, path] of allowed) {
    const response =
      method === 'GET'
        ? await GET(new Request(`http://127.0.0.1:3000${path}`))
        : await POST(
            new Request(`http://127.0.0.1:3000${path}`, {
              method,
              body: '{}',
            }),
          );
    assert.equal(response.status, 201, `${method} ${path}`);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  assert.equal(seen.length, allowed.length);
  assert.equal(seen[0], 'http://127.0.0.1:3001/api/memberships');
  assert.equal(
    seen[1],
    `http://127.0.0.1:3001/api/memberships/offerings/${offeringId}`,
  );
  // There is no account directory, no address lookup and no free-form
  // membership sub-resource to leak through the presentation proxy.
  const rejected: readonly (readonly [string, string])[] = [
    ['GET', '/api/memberships/accounts'],
    ['GET', `/api/memberships/lookup?email=synthetic%40example.invalid`],
    ['POST', `/api/memberships/offerings/${offeringId}`],
    [
      'POST',
      `/api/memberships/offerings/${offeringId}/teaching/${enrollmentId}/update`,
    ],
    [
      'POST',
      `/api/memberships/offerings/${offeringId}/enrollments/${enrollmentId}`,
    ],
    ['DELETE', `/api/memberships/offerings/${offeringId}/enrollments`],
  ];
  for (const [method, path] of rejected) {
    const forwardedBefore = seen.length;
    const response =
      method === 'DELETE'
        ? await PUT(new Request(`http://127.0.0.1:3000${path}`, { method }))
        : method === 'GET'
          ? await GET(new Request(`http://127.0.0.1:3000${path}`))
          : await POST(
              new Request(`http://127.0.0.1:3000${path}`, {
                method,
                body: '{}',
              }),
            );
    assert.ok(response.status === 404 || response.status === 405, path);
    assert.equal(seen.length, forwardedBefore, path);
  }
});

test('forwards only the allowlisted assignment and extension routes and rejects others', async () => {
  const assignmentId = '10000000-0000-4000-8000-000000000001';
  const extensionId = '10000000-0000-4000-8000-000000000002';
  const seen: string[] = [];
  mockFetch(async (input) => {
    seen.push(String(input));
    return Response.json({ status: 'accepted' }, { status: 201 });
  });
  const allowed: readonly (readonly [string, string])[] = [
    ['GET', '/api/assignments'],
    ['POST', '/api/assignments'],
    ['GET', '/api/assignments/managed'],
    ['GET', `/api/assignments/${assignmentId}`],
    ['POST', `/api/assignments/${assignmentId}/update`],
    ['POST', `/api/assignments/${assignmentId}/extensions`],
    [
      'POST',
      `/api/assignments/${assignmentId}/extensions/${extensionId}/update`,
    ],
  ];
  for (const [method, path] of allowed) {
    const response =
      method === 'GET'
        ? await GET(new Request(`http://127.0.0.1:3000${path}`))
        : await POST(
            new Request(`http://127.0.0.1:3000${path}`, {
              method,
              body: '{}',
            }),
          );
    assert.equal(response.status, 201, `${method} ${path}`);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  assert.equal(seen.length, allowed.length);
  assert.equal(
    seen[3],
    `http://127.0.0.1:3001/api/assignments/${assignmentId}`,
  );
  // There is no deletion, no direct publication or mark route, no bulk deadline
  // change and no free-form extension sub-resource to leak through the proxy.
  const rejected: readonly (readonly [string, string])[] = [
    ['DELETE', `/api/assignments/${assignmentId}`],
    ['POST', `/api/assignments/${assignmentId}/delete`],
    ['POST', `/api/assignments/${assignmentId}/publish`],
    ['POST', `/api/assignments/${assignmentId}/marks`],
    ['POST', `/api/assignments/${assignmentId}/deadline`],
    ['GET', `/api/assignments/${assignmentId}/extensions`],
    ['DELETE', `/api/assignments/${assignmentId}/extensions/${extensionId}`],
    [
      'POST',
      `/api/assignments/${assignmentId}/extensions/${extensionId}/delete`,
    ],
    ['GET', '/api/assignments/accounts'],
    ['GET', '/api/assignments/lookup?email=synthetic%40example.invalid'],
  ];
  for (const [method, path] of rejected) {
    const forwardedBefore = seen.length;
    const response =
      method === 'DELETE'
        ? await PUT(new Request(`http://127.0.0.1:3000${path}`, { method }))
        : method === 'GET'
          ? await GET(new Request(`http://127.0.0.1:3000${path}`))
          : await POST(
              new Request(`http://127.0.0.1:3000${path}`, {
                method,
                body: '{}',
              }),
            );
    assert.ok(response.status === 404 || response.status === 405, path);
    assert.equal(seen.length, forwardedBefore, path);
  }
});

test('preserves individual session Set-Cookie headers including logout expiry, not arbitrary response context', async () => {
  const cookies = [
    'aegis.local-session=rotated; Path=/; HttpOnly; SameSite=Strict',
    'aegis.local-session=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly; SameSite=Strict',
  ];
  const upstreamHeaders = new Headers({
    'Content-Type': 'application/json',
    'Cache-Control': 'public, max-age=3600',
    'Access-Control-Allow-Origin': '*',
    'x-internal-context': 'private',
  });
  for (const cookie of [
    ...cookies,
    'other=private; Path=/; HttpOnly; SameSite=Strict',
    'aegis.local-session=bad; Domain=localhost; Path=/; HttpOnly; SameSite=Strict',
    'aegis.local-session=bad; Path=/auth; HttpOnly; SameSite=Strict',
    'aegis.local-session=bad; Path=/; SameSite=Strict',
    'aegis.local-session=bad; Path=/; HttpOnly; SameSite=Strict; SameSite=None',
    'aegis.local-session=lax; Path=/; HttpOnly; SameSite=Lax',
  ])
    upstreamHeaders.append('Set-Cookie', cookie);
  mock.method(
    globalThis,
    'fetch',
    async () => new Response('{}', { headers: upstreamHeaders }),
  );
  const response = await GET(
    new Request('http://localhost:3000/api/auth/session'),
  );
  assert.deepEqual(response.headers.getSetCookie(), cookies);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('vary'), 'Cookie, Origin');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.equal(response.headers.get('x-internal-context'), null);
});

test('HTTPS response cookies require Secure and host-only scope', async () => {
  const valid =
    '__Host-aegis-session=synthetic; Secure; HttpOnly; Path=/; SameSite=Strict';
  const headers = new Headers();
  for (const cookie of [
    valid,
    '__Host-aegis-session=bad; HttpOnly; Path=/; SameSite=Strict',
    '__Host-aegis-session=bad; Secure; HttpOnly; Path=/; Domain=example.invalid; SameSite=Strict',
    'aegis.local-session=wrong; HttpOnly; Path=/; SameSite=Strict',
  ])
    headers.append('Set-Cookie', cookie);
  mock.method(globalThis, 'fetch', async () => new Response('{}', { headers }));
  const response = await GET(
    new Request('https://example.invalid/api/auth/session'),
  );
  assert.deepEqual(response.headers.getSetCookie(), [valid]);
});

test('forwards only the allowlisted private-file routes and bounds the multipart route alone', async () => {
  const fileId = '10000000-0000-4000-8000-0000000000aa';
  const seen: string[] = [];
  mockFetch(async (input, options) => {
    seen.push(String(input));
    // Only the upload route may exceed the JSON cap, and the body must arrive
    // byte-for-byte so the multipart boundary survives the proxy.
    const body = options.body as Uint8Array | undefined;
    return Response.json(
      { status: 'received', bytes: body?.byteLength ?? 0 },
      { status: 201 },
    );
  });

  for (const [method, path] of [
    ['GET', '/api/private-files'],
    ['GET', '/api/private-files/limits'],
    ['GET', `/api/private-files/${fileId}`],
    ['GET', `/api/private-files/${fileId}/download`],
    ['POST', '/api/private-files'],
  ] as const) {
    const response =
      method === 'GET'
        ? await GET(new Request(`http://127.0.0.1:3000${path}`))
        : await POST(
            new Request(`http://127.0.0.1:3000${path}`, {
              method,
              body: '--synthetic-boundary--',
            }),
          );
    assert.equal(response.status, 201, `${method} ${path}`);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  assert.equal(seen.length, 5);

  // A body of 64 KiB is far above the JSON cap but inside the multipart bound,
  // and only the documented upload route accepts it.
  const large = 'x'.repeat(64 * 1024);
  const uploaded = await POST(
    new Request('http://127.0.0.1:3000/api/private-files', {
      method: 'POST',
      body: large,
    }),
  );
  assert.equal(uploaded.status, 201);
  assert.equal((await uploaded.json()).bytes, large.length);

  // None of these is routable, so nothing extra reaches the backend.
  const forwardedBefore = seen.length;
  for (const [method, path, body] of [
    ['POST', '/api/auth/password', large],
    ['POST', `/api/private-files/${fileId}`, '{}'],
    ['POST', '/api/private-files/limits', '{}'],
    ['POST', '/api/private-files/arbitrary', '{}'],
    ['DELETE', `/api/private-files/${fileId}`, undefined],
  ] as const) {
    const response =
      method === 'DELETE'
        ? await PUT(new Request(`http://127.0.0.1:3000${path}`, { method }))
        : await POST(
            new Request(`http://127.0.0.1:3000${path}`, {
              method,
              body,
            }),
          );
    assert.ok(
      response.status === 404 ||
        response.status === 405 ||
        response.status === 413,
      `${method} ${path} => ${response.status}`,
    );
  }
  // An ordinary JSON route still refuses the same oversized body with 413.
  assert.equal(
    (
      await POST(
        new Request('http://127.0.0.1:3000/api/auth/password', {
          method: 'POST',
          body: large,
        }),
      )
    ).status,
    413,
  );
  assert.equal(seen.length, forwardedBefore);
});

test('forwards only the allowlisted material routes and bounds the multipart intake alone', async () => {
  const materialId = '10000000-0000-4000-8000-0000000000ba';
  const seen: string[] = [];
  mockFetch(async (input, options) => {
    seen.push(String(input));
    const body = options.body as Uint8Array | undefined;
    return Response.json(
      { status: 'accepted', bytes: body?.byteLength ?? 0 },
      { status: 201 },
    );
  });

  for (const [method, path] of [
    ['GET', '/api/materials'],
    ['GET', '/api/materials/managed'],
    ['GET', '/api/materials/uploads'],
    ['GET', '/api/materials/limits'],
    ['GET', `/api/materials/${materialId}`],
    ['GET', `/api/materials/${materialId}/download`],
    ['POST', '/api/materials'],
    ['POST', '/api/materials/upload'],
    ['POST', `/api/materials/${materialId}/update`],
    ['POST', `/api/materials/${materialId}/publish`],
    ['POST', `/api/materials/${materialId}/retire`],
  ] as const) {
    const response =
      method === 'GET'
        ? await GET(new Request(`http://127.0.0.1:3000${path}`))
        : await POST(
            new Request(`http://127.0.0.1:3000${path}`, {
              method,
              body: '--synthetic-boundary--',
            }),
          );
    assert.equal(response.status, 201, `${method} ${path}`);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  assert.equal(seen.length, 11);
  assert.equal(seen[0], 'http://127.0.0.1:3001/api/materials');
  assert.equal(seen[7], 'http://127.0.0.1:3001/api/materials/upload');

  // Material intake is the only material route that may carry a multipart body.
  const large = 'x'.repeat(64 * 1024);
  const uploaded = await POST(
    new Request('http://127.0.0.1:3000/api/materials/upload', {
      method: 'POST',
      body: large,
    }),
  );
  assert.equal(uploaded.status, 201);
  assert.equal((await uploaded.json()).bytes, large.length);
  assert.equal(
    (
      await POST(
        new Request(
          `http://127.0.0.1:3000/api/materials/${materialId}/publish`,
          {
            method: 'POST',
            body: large,
          },
        ),
      )
    ).status,
    413,
  );

  const forwardedBefore = seen.length;
  for (const [method, path] of [
    ['POST', '/api/materials/arbitrary'],
    ['POST', '/api/materials/limits'],
    ['POST', `/api/materials/${materialId}`],
    ['GET', `/api/materials/${materialId}/audit`],
    ['GET', `/api/materials/${materialId}/download/extra`],
    ['DELETE', `/api/materials/${materialId}`],
    ['GET', '/api/materials/download'],
  ] as const) {
    const response =
      method === 'DELETE'
        ? await PUT(new Request(`http://127.0.0.1:3000${path}`, { method }))
        : method === 'GET'
          ? await GET(new Request(`http://127.0.0.1:3000${path}`))
          : await POST(
              new Request(`http://127.0.0.1:3000${path}`, {
                method,
                body: '{}',
              }),
            );
    assert.ok(response.status === 404 || response.status === 405, path);
    assert.equal(seen.length, forwardedBefore, path);
  }
});

test('forwards only the allowlisted submission routes and bounds the assignment upload alone', async () => {
  const assignmentId = '10000000-0000-4000-8000-0000000000ac';
  const seen: string[] = [];
  mockFetch(async (input, options) => {
    seen.push(String(input));
    const body = options.body as Uint8Array | undefined;
    return Response.json(
      { status: 'received', bytes: body?.byteLength ?? 0 },
      { status: 201 },
    );
  });

  for (const [method, path] of [
    ['GET', '/api/submissions'],
    ['GET', '/api/submissions/marking'],
    ['GET', `/api/submissions/${assignmentId}`],
    ['POST', '/api/submissions'],
  ] as const) {
    const response =
      method === 'GET'
        ? await GET(new Request(`http://127.0.0.1:3000${path}`))
        : await POST(
            new Request(`http://127.0.0.1:3000${path}`, {
              method,
              body: '--synthetic-boundary--',
            }),
          );
    assert.equal(response.status, 201, `${method} ${path}`);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  assert.equal(seen.length, 4);

  // The submission upload is another documented multipart route: a 1 MiB body
  // is far above the JSON cap and still inside that bound.
  const large = 'x'.repeat(1024 * 1024);
  const uploaded = await POST(
    new Request('http://127.0.0.1:3000/api/submissions', {
      method: 'POST',
      body: large,
    }),
  );
  assert.equal(uploaded.status, 201);
  assert.equal((await uploaded.json()).bytes, large.length);

  // A body over the documented 21 MiB envelope is refused by the proxy before
  // any byte reaches the backend, on the multipart route itself.
  const forwardedBefore = seen.length;
  const oversized = await POST(
    new Request('http://127.0.0.1:3000/api/submissions', {
      method: 'POST',
      headers: { 'content-length': String(22 * 1024 * 1024) },
      body: large,
    }),
  );
  assert.equal(oversized.status, 413);
  assert.equal(seen.length, forwardedBefore);

  // None of these is routable, so nothing extra reaches the backend.
  for (const [method, path] of [
    ['POST', `/api/submissions/${assignmentId}`],
    ['POST', '/api/submissions/marking'],
    ['GET', '/api/submissions/marking/arbitrary'],
    ['DELETE', `/api/submissions/${assignmentId}`],
  ] as const) {
    const response =
      method === 'DELETE'
        ? await PUT(new Request(`http://127.0.0.1:3000${path}`, { method }))
        : method === 'GET'
          ? await GET(new Request(`http://127.0.0.1:3000${path}`))
          : await POST(new Request(`http://127.0.0.1:3000${path}`, { method }));
    assert.ok(
      response.status === 404 ||
        response.status === 405 ||
        response.status === 413,
      `${method} ${path} => ${response.status}`,
    );
  }
  assert.equal(seen.length, forwardedBefore);
});

test('forwards only the allowlisted grade, publication and result routes', async () => {
  const assignmentId = '10000000-0000-4000-8000-0000000000ad';
  const draftId = '10000000-0000-4000-8000-0000000000ae';
  const seen: string[] = [];
  mockFetch(async (input) => {
    seen.push(String(input));
    return Response.json({ status: 'accepted' }, { status: 201 });
  });

  for (const path of [
    `/api/grades/drafts/${draftId}/update`,
    `/api/grades/drafts/${draftId}/confirm`,
    `/api/grades/drafts/${draftId}/publish`,
    '/api/grades/drafts',
  ]) {
    const response = await POST(
      new Request(`http://127.0.0.1:3000${path}`, {
        method: 'POST',
        body: '{}',
      }),
    );
    assert.equal(response.status, 201, path);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  assert.equal(seen.length, 4);
  const marking = await GET(
    new Request('http://127.0.0.1:3000/api/grades/assignments'),
  );
  assert.equal(marking.status, 201);
  const detail = await GET(
    new Request(`http://127.0.0.1:3000/api/grades/assignments/${assignmentId}`),
  );
  assert.equal(detail.status, 201);
  // The student's own released result and history is a read of its own, and it
  // is forwarded on exactly that one method.
  const results = await GET(
    new Request('http://127.0.0.1:3000/api/grades/results'),
  );
  assert.equal(results.status, 201);
  assert.equal(results.headers.get('cache-control'), 'private, no-store');
  assert.equal(seen.length, 7);

  // A JSON-only route keeps the small cap: a body over 16 KiB is refused before
  // the backend sees it, because a grade body is a short score and a note.
  const forwardedBefore = seen.length;
  const oversized = await POST(
    new Request('http://127.0.0.1:3000/api/grades/drafts', {
      method: 'POST',
      headers: { 'content-length': String(17 * 1024) },
      body: 'x'.repeat(17 * 1024),
    }),
  );
  assert.equal(oversized.status, 413);
  assert.equal(seen.length, forwardedBefore);

  // There is no proxy route that could delete, re-publish under a different
  // verb, look up a draft by identifier or read a draft list. Publishing is a
  // legitimate `POST` above, but only on that one verb and path shape: the same
  // path with `DELETE`, and the student result read with `POST`, are refused
  // with `405` and never reach the backend.
  for (const [method, path, expected] of [
    ['GET', '/api/grades/drafts', 405],
    ['POST', `/api/grades/assignments/${assignmentId}`, 405],
    ['POST', `/api/grades/drafts/${draftId}`, 404],
    ['DELETE', `/api/grades/drafts/${draftId}/publish`, 405],
    ['DELETE', `/api/grades/drafts/${draftId}`, 404],
    ['POST', '/api/grades/results', 405],
    ['GET', `/api/grades/assignments/${assignmentId}/${draftId}`, 404],
  ] as const) {
    const response =
      method === 'DELETE'
        ? await PUT(new Request(`http://127.0.0.1:3000${path}`, { method }))
        : method === 'GET'
          ? await GET(new Request(`http://127.0.0.1:3000${path}`))
          : await POST(new Request(`http://127.0.0.1:3000${path}`, { method }));
    assert.equal(response.status, expected, `${method} ${path}`);
    if (expected === 405)
      assert.ok(
        (response.headers.get('allow') ?? '').length > 0,
        `${method} ${path} names the verb it allowed`,
      );
  }
  assert.equal(seen.length, forwardedBefore);
});

test('forwards only the allowlisted amendment routes', async () => {
  const amendmentId = '10000000-0000-4000-8000-0000000000b1';
  const seen: string[] = [];
  mockFetch(async (input) => {
    seen.push(String(input));
    return Response.json({ status: 'accepted' }, { status: 201 });
  });

  // The request list is `GET, POST` on one exact path; a decision is a `POST` on
  // exactly one request's decision sub-resource; and one request is a `GET`.
  for (const path of [
    '/api/amendments',
    `/api/amendments/${amendmentId}`,
    `/api/amendments/${amendmentId}/decision`,
  ]) {
    const method =
      path === '/api/amendments'
        ? 'POST'
        : path.endsWith('decision')
          ? 'POST'
          : 'GET';
    const response =
      method === 'POST'
        ? await POST(
            new Request(`http://127.0.0.1:3000${path}`, {
              method: 'POST',
              body: '{}',
            }),
          )
        : await GET(new Request(`http://127.0.0.1:3000${path}`));
    assert.equal(response.status, 201, `${method} ${path}`);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  assert.equal(seen.length, 3);

  // There is no proxy route that edits a proposal, decides in place, reads a
  // decision or touches an amendment with a verb it does not have. A changed
  // payload is a new request, so an "edit" path does not exist at all.
  const forwardedBefore = seen.length;
  for (const [method, path, expected] of [
    ['GET', '/api/amendments', 201],
    ['DELETE', `/api/amendments/${amendmentId}/decision`, 405],
    ['DELETE', `/api/amendments/${amendmentId}`, 405],
    ['POST', `/api/amendments/${amendmentId}/update`, 404],
    ['POST', `/api/amendments/${amendmentId}/edit`, 404],
    ['GET', `/api/amendments/${amendmentId}/decision`, 405],
    ['POST', `/api/amendments/${amendmentId}`, 405],
    ['GET', '/api/amendments/not-an-identifier', 404],
    ['POST', '/api/amendments/not-an-identifier/decision', 404],
  ] as const) {
    const response =
      method === 'DELETE'
        ? await PUT(new Request(`http://127.0.0.1:3000${path}`, { method }))
        : method === 'GET'
          ? await GET(new Request(`http://127.0.0.1:3000${path}`))
          : await POST(new Request(`http://127.0.0.1:3000${path}`, { method }));
    assert.equal(response.status, expected, `${method} ${path}`);
    if (expected === 405)
      assert.ok(
        (response.headers.get('allow') ?? '').length > 0,
        `${method} ${path} names the verb it allowed`,
      );
  }
  // Only the one allowlisted `GET /api/amendments` reached the backend.
  assert.equal(seen.length, forwardedBefore + 1);
});

test('forwards only the allowlisted privacy and retention routes', async () => {
  const requestId = '10000000-0000-4000-8000-0000000000c1';
  const seen: string[] = [];
  mockFetch(async (input) => {
    seen.push(String(input));
    return Response.json({ status: 'recorded' }, { status: 201 });
  });

  // The queue and the retention status are reads; recording, deciding,
  // completing, marking a discussion, extending and running the sweep are all
  // `POST`s on fixed paths.
  for (const [method, path] of [
    ['GET', '/api/privacy/requests'],
    ['POST', '/api/privacy/requests'],
    ['POST', `/api/privacy/requests/${requestId}/decision`],
    ['POST', `/api/privacy/requests/${requestId}/complete`],
    ['POST', '/api/privacy/profiles/discussion'],
    ['POST', '/api/privacy/retention/extensions'],
    ['GET', '/api/privacy/retention'],
    ['POST', '/api/privacy/retention/run'],
  ] as const) {
    const response =
      method === 'GET'
        ? await GET(new Request(`http://127.0.0.1:3000${path}`))
        : await POST(
            new Request(`http://127.0.0.1:3000${path}`, {
              method: 'POST',
              body: '{}',
            }),
          );
    assert.equal(response.status, 201, `${method} ${path}`);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  assert.equal(seen.length, 8);

  const forwardedBefore = seen.length;
  // No proxy route deletes a request, reads a single request, invents a "purge"
  // or "erase" endpoint, or reaches a retention path with a verb it does not
  // have. Deleting history is not an operation this product exposes at all.
  for (const [method, path, expected] of [
    // A single request is not a readable resource at all, so even the read
    // verbs are unknown rather than merely disallowed.
    ['DELETE', `/api/privacy/requests/${requestId}`, 404],
    ['GET', `/api/privacy/requests/${requestId}`, 404],
    ['PUT', `/api/privacy/requests/${requestId}/decision`, 405],
    ['GET', `/api/privacy/requests/${requestId}/decision`, 405],
    ['POST', `/api/privacy/requests/${requestId}/erase`, 404],
    ['POST', `/api/privacy/requests/${requestId}/delete`, 404],
    ['GET', `/api/privacy/requests/not-an-identifier`, 404],
    ['POST', `/api/privacy/requests/not-an-identifier/decision`, 404],
    ['POST', '/api/privacy/retention/purge', 404],
    ['DELETE', '/api/privacy/retention', 405],
    ['POST', '/api/privacy/retention', 405],
    ['GET', '/api/privacy/profiles', 404],
  ] as const) {
    const response =
      method === 'GET'
        ? await GET(new Request(`http://127.0.0.1:3000${path}`))
        : method === 'POST'
          ? await POST(
              new Request(`http://127.0.0.1:3000${path}`, {
                method: 'POST',
                body: '{}',
              }),
            )
          : await PUT(new Request(`http://127.0.0.1:3000${path}`, { method }));
    assert.equal(response.status, expected, `${method} ${path}`);
    if (expected === 405)
      assert.ok(
        (response.headers.get('allow') ?? '').length > 0,
        `${method} ${path} names the verb it allowed`,
      );
  }
  assert.equal(seen.length, forwardedBefore);

  // A strict body still reaches the backend untouched: the proxy never trims or
  // normalises a field, so the API's `.strict()` refusal is the real decision.
  mockFetch(async (input, options) => {
    assert.equal(input, 'http://127.0.0.1:3001/api/privacy/retention/run');
    assert.equal(
      await new Response(options.body).text(),
      '{"batch":"20","unexpected":true}',
    );
    return Response.json({ status: 'refused' }, { status: 400 });
  });
  const refused = await POST(
    new Request('http://127.0.0.1:3000/api/privacy/retention/run', {
      method: 'POST',
      body: '{"batch":"20","unexpected":true}',
    }),
  );
  assert.equal(refused.status, 400);
});

test('forwards only the allowlisted report routes and relays a bounded CSV disposition', async () => {
  const assignmentId = '10000000-0000-4000-8000-0000000000c1';
  const exportId = '10000000-0000-4000-8000-0000000000c2';
  const seen: string[] = [];
  mockFetch(async (input) => {
    seen.push(String(input));
    return Response.json({ status: 'accepted' }, { status: 201 });
  });

  // The catalogue is one `GET`; a counted report names one assignment in the
  // path; the assessment report and the export creation are each their own exact
  // path. Nothing here is a prefix rule.
  for (const path of [
    '/api/reports',
    `/api/reports/aggregate/${assignmentId}`,
    '/api/reports/assessment',
    '/api/reports/exports',
    `/api/reports/exports/${exportId}/download`,
  ]) {
    const method =
      path === '/api/reports/exports'
        ? 'POST'
        : path.endsWith('/download')
          ? 'GET'
          : 'GET';
    const response =
      method === 'POST'
        ? await POST(
            new Request(`http://127.0.0.1:3000${path}`, {
              method: 'POST',
              body: '{}',
            }),
          )
        : await GET(new Request(`http://127.0.0.1:3000${path}`));
    assert.equal(response.status, 201, `${method} ${path}`);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  assert.equal(seen.length, 5);

  // There is no generic export route: no path that exports a table, a filter, a
  // format or an arbitrary scope reaches the backend at all.
  const forwardedBefore = seen.length;
  for (const [method, path, expected] of [
    ['GET', '/api/reports/exports', 405],
    ['GET', '/api/reports/export', 404],
    ['POST', '/api/reports/export', 404],
    ['GET', '/api/reports/roster', 404],
    ['POST', '/api/reports/aggregate', 404],
    ['POST', '/api/reports/assessment', 405],
    ['GET', '/api/reports/catalogue', 404],
    ['DELETE', `/api/reports/exports/${exportId}/download`, 405],
    ['GET', `/api/reports/exports/${exportId}`, 404],
    ['GET', '/api/reports/aggregate/not-an-identifier', 404],
    ['POST', `/api/reports/exports/${exportId}/download`, 405],
  ] as const) {
    const response =
      method === 'DELETE'
        ? await PUT(new Request(`http://127.0.0.1:3000${path}`, { method }))
        : method === 'GET'
          ? await GET(new Request(`http://127.0.0.1:3000${path}`))
          : await POST(new Request(`http://127.0.0.1:3000${path}`, { method }));
    assert.equal(response.status, expected, `${method} ${path}`);
    if (expected === 405)
      assert.ok(
        (response.headers.get('allow') ?? '').length > 0,
        `${method} ${path} names the verb it allowed`,
      );
  }
  assert.equal(seen.length, forwardedBefore);
  mock.restoreAll();

  // The generated artifact is a server-named CSV. Only that exact shape is
  // relayed; an inline disposition, a path, a second parameter or another
  // extension is dropped even when the backend sent it.
  const artifact =
    'attachment; filename="aegis-assessment-roster-' + exportId + '.csv"';
  mockFetch(
    async () =>
      new Response('personId,displayName\r\n', {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': artifact,
          'X-Content-Type-Options': 'nosniff',
        },
      }),
  );
  const served = await GET(
    new Request(
      `http://127.0.0.1:3000/api/reports/exports/${exportId}/download`,
    ),
  );
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-disposition'), artifact);
  assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(served.headers.get('cache-control'), 'private, no-store');
  assert.equal(await served.text(), 'personId,displayName\r\n');
  mock.restoreAll();

  for (const rejected of [
    'inline; filename="aegis-assessment-roster.csv"',
    'attachment; filename="../../etc/passwd.csv"',
    'attachment; filename="roster.html"',
    `attachment; filename="${exportId}.csv"; filename*=UTF-8''second.csv`,
  ]) {
    mock.restoreAll();
    mockFetch(
      async () =>
        new Response('{}', { headers: { 'Content-Disposition': rejected } }),
    );
    const refused = await GET(
      new Request(
        `http://127.0.0.1:3000/api/reports/exports/${exportId}/download`,
      ),
    );
    assert.equal(refused.status, 200, rejected);
    assert.equal(refused.headers.get('content-disposition'), null, rejected);
  }
  mock.restoreAll();

  // A header carrying a line break is refused by the fetch constructor itself;
  // whichever way it fails, the proxy never relays a disposition or a second
  // header through it.
  mockFetch(async () => {
    const headers = new Headers();
    headers.set('Content-Disposition', 'attachment; filename="roster.csv"');
    try {
      headers.set(
        'Content-Disposition',
        'attachment; filename="a.csv"\r\nX-Injected: 1',
      );
    } catch {
      // Node refuses the value outright; the response then carries no
      // disposition at all, which is the same outcome the proxy enforces.
    }
    return new Response('{}', { headers });
  });
  const lineBreak = await GET(
    new Request(
      `http://127.0.0.1:3000/api/reports/exports/${exportId}/download`,
    ),
  );
  assert.notEqual(
    lineBreak.headers.get('x-injected'),
    '1',
    'a header line break is never relayed',
  );
  mock.restoreAll();
});

test('relays only the documented attachment dispositions and never other download headers', async () => {
  const fileId = '10000000-0000-4000-8000-0000000000ab';
  const approved =
    'attachment; filename="submission.pdf"; filename*=UTF-8\'\'submission.pdf';
  mockFetch(
    async () =>
      new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': approved,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'X-Internal-Path': '/private/tmp/synthetic',
        },
      }),
  );
  const response = await GET(
    new Request(`http://127.0.0.1:3000/api/private-files/${fileId}/download`),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-disposition'), approved);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-internal-path'), null);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');

  for (const rejected of [
    'inline; filename="submission.pdf"',
    'attachment; filename="../../etc/passwd"',
    'attachment; filename="submission.html"; filename*=UTF-8\'\'submission.html',
    'attachment; filename="submission.pdf"; filename*=UTF-8\'\'submission.pdf; filename="x.pdf"',
  ]) {
    mock.restoreAll();
    mockFetch(
      async () =>
        new Response('{}', {
          headers: { 'Content-Disposition': rejected },
        }),
    );
    const refused = await GET(
      new Request(`http://127.0.0.1:3000/api/private-files/${fileId}/download`),
    );
    assert.equal(refused.status, 200, rejected);
    assert.equal(refused.headers.get('content-disposition'), null, rejected);
  }
  mock.restoreAll();
});

test('preserves backend denial status and body without caching', async () => {
  mock.method(globalThis, 'fetch', async () =>
    Response.json({ status: 'reauthentication-required' }, { status: 403 }),
  );
  const response = await POST(
    new Request('http://localhost:3000/api/auth/freshness', { method: 'POST' }),
  );
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), {
    status: 'reauthentication-required',
  });
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
});

test('fails closed on redirects and network errors', async () => {
  for (const result of ['redirect', 'network']) {
    mock.method(globalThis, 'fetch', async () => {
      if (result === 'network') throw new Error('Synthetic outage');
      return new Response(null, {
        status: 307,
        headers: { Location: 'https://example.invalid' },
      });
    });
    const response = await GET(
      new Request('http://localhost:3000/api/auth/session'),
    );
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('location'), null);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    mock.restoreAll();
  }
});

test('account requests bootstrap auth CSRF for each mutation without token persistence', async () => {
  let bootstraps = 0;
  const fetchMock = mockFetch(async (input, options) => {
    assert.equal(options.cache, 'no-store');
    assert.equal(options.credentials, 'same-origin');
    if (input === '/api/auth/csrf') {
      bootstraps += 1;
      return Response.json({ csrfToken: `synthetic-${bootstraps}` });
    }
    assert.equal(input, '/api/auth/logout');
    assert.equal(
      new Headers(options.headers).get('x-csrf-token'),
      `synthetic-${bootstraps}`,
    );
    return Response.json({ status: 'signed-out' }, { status: 201 });
  });
  await accountRequest('/api/auth/logout', {});
  await accountRequest('/api/auth/logout', {});
  assert.equal(bootstraps, 2);
  assert.equal(fetchMock.mock.callCount(), 4);
});

test('account requests expose server freshness rejection without treating it as success', async () => {
  mockFetch(async (input) =>
    input === '/api/auth/csrf'
      ? Response.json({ csrfToken: 'synthetic' })
      : Response.json({ status: 'reauthentication-required' }, { status: 403 }),
  );
  await assert.rejects(
    accountRequest('/api/auth/freshness', {}),
    (error: unknown) => {
      assert.ok(error instanceof AccountRequestError);
      assert.equal(error.status, 403);
      assert.deepEqual(error.result, { status: 'reauthentication-required' });
      return true;
    },
  );
});
