import { cookies, headers } from 'next/headers';
import Link from 'next/link';
import { AccountShell } from '../account-shell';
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
    <AccountShell
      title="Permission check"
      intro={
        <p>
          A test page that lists the sample grade resources your account can
          open. It is not a gradebook.
        </p>
      }
    >
      {items ? (
        <>
          <h2>Resources you can open</h2>
          {items.length ? (
            <ul>
              {items.map((item) => (
                <li key={item.id}>
                  {item.label}{' '}
                  <a
                    href={`/api/permission-probe/resources/${item.id}/download`}
                  >
                    Download sample resource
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
          Access unavailable. <Link href="/sign-in">Sign in</Link>, then refresh
          this page.
        </p>
      )}
    </AccountShell>
  );
}
