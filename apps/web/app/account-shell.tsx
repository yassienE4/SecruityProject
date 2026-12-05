import type { ReactNode } from 'react';

/**
 * The frame of every working page: a title, a short introduction, an optional
 * collapsed "How this page works" section for the security detail, and the
 * page's own controls in one labelled region.
 */
export function AccountShell({
  title,
  intro,
  about,
  children,
}: {
  title: string;
  intro?: ReactNode;
  about?: ReactNode;
  children: ReactNode;
}) {
  return (
    <main className="account-page">
      <div className="page-head">
        <h1>{title}</h1>
        {intro && <div className="page-intro">{intro}</div>}
        {about && (
          <details className="page-about">
            <summary>How this page works</summary>
            {about}
          </details>
        )}
      </div>
      <section className="account-panel" aria-label={title}>
        {children}
      </section>
    </main>
  );
}
