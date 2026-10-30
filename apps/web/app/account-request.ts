export async function accountRequest(
  path: string,
  body: Record<string, string | number>,
): Promise<unknown> {
  const options = {
    cache: 'no-store' as const,
    credentials: 'same-origin' as const,
    signal: AbortSignal.timeout(15000),
  };
  const csrfResponse = await fetch('/api/auth/csrf', options);
  if (!csrfResponse.ok) throw new Error('Request rejected');
  const csrf: unknown = await csrfResponse.json();
  if (
    typeof csrf !== 'object' ||
    csrf === null ||
    !('csrfToken' in csrf) ||
    typeof csrf.csrfToken !== 'string'
  )
    throw new Error('Request rejected');
  const response = await fetch(path, {
    ...options,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-csrf-token': csrf.csrfToken,
    },
    body: JSON.stringify(body),
  });
  const result: unknown = await response.json();
  if (response.status !== 201)
    throw new AccountRequestError(response.status, result);
  return result;
}

export function hasStatus(
  response: unknown,
  status: string,
): response is { status: string } {
  return (
    typeof response === 'object' &&
    response !== null &&
    'status' in response &&
    response.status === status
  );
}

export class AccountRequestError extends Error {
  constructor(
    readonly status: number,
    readonly result: unknown,
  ) {
    super('Request rejected');
  }
}

/**
 * Bootstrap a CSRF token and submit a `multipart/form-data` body.
 *
 * Separate from `accountRequest` because a file upload must not be serialized to
 * JSON and must not be re-encoded through a string. The token is fetched per
 * call and never persisted, exactly like the JSON path. The origin header is
 * added by the browser itself, and the backend rejects a foreign one.
 */
export async function formRequest(
  path: string,
  body: FormData,
): Promise<{ status: number; result: unknown }> {
  const options = {
    cache: 'no-store' as const,
    credentials: 'same-origin' as const,
    signal: AbortSignal.timeout(120000),
  };
  const csrfResponse = await fetch('/api/auth/csrf', options);
  if (!csrfResponse.ok) throw new Error('Request rejected');
  const csrf: unknown = await csrfResponse.json();
  if (
    typeof csrf !== 'object' ||
    csrf === null ||
    !('csrfToken' in csrf) ||
    typeof csrf.csrfToken !== 'string'
  )
    throw new Error('Request rejected');
  // The browser sets the multipart boundary and Content-Type. Setting either by
  // hand would corrupt the body.
  const response = await fetch(path, {
    ...options,
    method: 'POST',
    headers: { 'x-csrf-token': csrf.csrfToken },
    body,
  });
  const result: unknown = await response.json().catch(() => null);
  return { status: response.status, result };
}
