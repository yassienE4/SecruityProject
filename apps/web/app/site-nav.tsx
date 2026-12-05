'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';
import { useVisibleNavigation } from './nav-access';

export function SiteNav() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const navigation = useVisibleNavigation();
  return (
    <nav aria-label="Sections" className="site-nav" data-open={open}>
      <button
        type="button"
        className="menu-button"
        aria-expanded={open}
        aria-controls="site-nav-groups"
        onClick={() => setOpen(!open)}
      >
        {open ? 'Close menu' : 'Menu'}
      </button>
      <div id="site-nav-groups" className="nav-groups">
        <Link
          href="/"
          className="nav-home"
          aria-current={pathname === '/' ? 'page' : undefined}
          onClick={() => setOpen(false)}
        >
          Home
        </Link>
        {navigation.map((group) => (
          <div key={group.title} className="nav-group">
            <p
              className="nav-title"
              id={`nav-${group.title.replace(/\W+/g, '-')}`}
            >
              {group.title}
            </p>
            <ul aria-labelledby={`nav-${group.title.replace(/\W+/g, '-')}`}>
              {group.links.map((link) => (
                <li key={link.href}>
                  <Link
                    href={link.href}
                    aria-current={pathname === link.href ? 'page' : undefined}
                    onClick={() => setOpen(false)}
                  >
                    {link.label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </nav>
  );
}
