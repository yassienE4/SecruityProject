'use client';

import { usePathname } from 'next/navigation';
import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { hasStatus } from './account-request';
import { navigation, type NavigationGroup } from './navigation';

/**
 * Pages anyone may open, signed in or not. Every other page is shown only when
 * the API lists it for the current session.
 */
const publicPages = new Set(['/verify']);

const PagesContext = createContext<ReadonlySet<string>>(publicPages);

function isPageList(body: unknown): body is { pages: string[] } {
  return (
    typeof body === 'object' &&
    body !== null &&
    'pages' in body &&
    Array.isArray(body.pages) &&
    body.pages.every((page) => typeof page === 'string')
  );
}

/**
 * Asks the API which pages the session can use, on load and after each
 * navigation, so signing in or out updates the menu. This only hides links:
 * each page still asks the API for its data, and the API decides.
 */
export function NavigationAccessProvider({
  children,
}: {
  children: ReactNode;
}) {
  const pathname = usePathname();
  const [pages, setPages] = useState<ReadonlySet<string>>(publicPages);
  useEffect(() => {
    let current = true;
    const options = {
      cache: 'no-store' as const,
      credentials: 'same-origin' as const,
      signal: AbortSignal.timeout(15000),
    };
    // Ask for the page list only when signed in, so an anonymous visitor does
    // not add a refused request to the audit trail on every page load.
    fetch('/api/auth/session', options)
      .then((response) => (response.ok ? response.json() : null))
      .then((session: unknown) =>
        hasStatus(session, 'authenticated')
          ? fetch('/api/account/navigation', options).then((response) =>
              response.ok ? response.json() : null,
            )
          : null,
      )
      .then((body: unknown) => {
        if (!current) return;
        setPages(
          new Set([...publicPages, ...(isPageList(body) ? body.pages : [])]),
        );
      })
      .catch(() => {
        if (current) setPages(publicPages);
      });
    return () => {
      current = false;
    };
  }, [pathname]);
  return (
    <PagesContext.Provider value={pages}>{children}</PagesContext.Provider>
  );
}

/** The navigation groups, keeping only links the session can use. */
export function useVisibleNavigation(): NavigationGroup[] {
  const pages = useContext(PagesContext);
  return navigation
    .map((group) => ({
      ...group,
      links: group.links.filter((link) => pages.has(link.href)),
    }))
    .filter((group) => group.links.length > 0);
}
