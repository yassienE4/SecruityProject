export async function accountRequest(
  path: string,
  body: Record<string, string>,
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
