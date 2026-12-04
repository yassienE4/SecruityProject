import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { AccountBar } from './account-bar';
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
        <AccountBar />
        {children}
      </body>
    </html>
  );
}
