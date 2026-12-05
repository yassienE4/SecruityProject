'use client';

import Link from 'next/link';
import { useVisibleNavigation } from './nav-access';

/** The home page's area cards, limited to pages the session can use. */
export function HomeSections() {
  const navigation = useVisibleNavigation();
  return (
    <section className="section-grid" aria-label="What you can do">
      {navigation.map((group) => (
        <article key={group.title} className="section-card">
          <h2>{group.title}</h2>
          <ul>
            {group.links.map((link) => (
              <li key={link.href}>
                <Link href={link.href}>{link.label}</Link>
                <span>{link.summary}</span>
              </li>
            ))}
          </ul>
        </article>
      ))}
    </section>
  );
}
