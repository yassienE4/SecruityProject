import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { AccountBar } from './account-bar';
import { ArabicToggle, LanguageProvider } from './language';
import { NavigationAccessProvider } from './nav-access';
import { SiteNav } from './site-nav';
import './styles.css';

export const metadata: Metadata = {
  title: 'Aegis LMS · Synthetic demonstration',
  description:
    'Synthetic-data demonstration environment. Not a live learning service.',
  robots: { index: false, follow: false },
};

// A prerendered page cannot carry the per-request CSP nonce from proxy.ts, so a
// production build would ship scripts the browser refuses to run.
export const dynamic = 'force-dynamic';

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <LanguageProvider>
          <NavigationAccessProvider>
            <div className="site-header">
              <Link href="/" className="brand">
                <span className="mark" aria-hidden="true">
                  A
                </span>
                <span>
                  Aegis <strong>LMS</strong>
                </span>
              </Link>
              <aside
                aria-label="Local demonstration notice"
                className="demo-notice"
              >
                Demonstration with synthetic data. Every person and record here
                is made up.
              </aside>
              <ArabicToggle />
              <AccountBar />
            </div>
            <div className="site-body">
              <SiteNav />
              <div className="site-content">{children}</div>
            </div>
          </NavigationAccessProvider>
        </LanguageProvider>
      </body>
    </html>
  );
}
