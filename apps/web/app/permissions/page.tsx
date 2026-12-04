import { cookies, headers } from 'next/headers';
import Link from 'next/link';
import { upstreamContext } from '../upstream-context';

export const dynamic = 'force-dynamic';

export default async function PermissionsPage() {
  const cookieStore = await cookies();
  const cookie =
    cookieStore.get('__Host-aegis-session') ??
    (process.env.AEGIS_RELEASE === '1'
      ? undefined
      : cookieStore.get('aegis.local-session'));
  let items: { id: string; label: string }[] | undefined;
  try {
    const response = await fetch(
      `${process.env.AEGIS_API_BASE ?? 'http://127.0.0.1:3001'}/api/permission-probe/resources?kind=grade`,
      {
        // The browser's own client context, so the API's session binding sees
        // the same device and network as on a direct request (SRS M06-05).
        headers: {
          ...upstreamContext(await headers()),
          ...(cookie ? { Cookie: `${cookie.name}=${cookie.value}` } : {}),
        },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      },
    );
    if (response.ok) items = (await response.json()).items;
  } catch {}
  return (
    <main>
      <h1>Scoped permission check</h1>
      <p>Synthetic authorization fixtures only. This is not a gradebook.</p>
      {items ? (
        <>
          <h2>Currently authorized resources</h2>
          {items.length ? (
            <ul>
              {items.map((item) => (
                <li key={item.id}>
                  {item.label}{' '}
                  <a
                    href={`/api/permission-probe/resources/${item.id}/download`}
                  >
                    Download synthetic resource
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p>No authorized resources.</p>
          )}
        </>
      ) : (
        <p role="status">
          Access unavailable. Sign in with MFA and refresh to check current
          access.
        </p>
      )}
      <Link href="/sign-in">Sign in</Link>
    </main>
  );
}
