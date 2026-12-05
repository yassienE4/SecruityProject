import { FoundationCheck } from './status';
import Link from 'next/link';

export default function HomePage() {
  return (
    <main>
      <header>
        <span className="mark" aria-hidden="true">
          A
        </span>
        <span>
          Aegis <strong>LMS</strong>
        </span>
        <span className="badge">LOCAL DEVELOPMENT</span>
        <Link href="/sign-in">Sign in</Link>
        <Link href="/privileges">Privilege requests</Link>
        <Link href="/recovery">Account recovery</Link>
        <Link href="/notifications">Delivery status</Link>
        <Link href="/announcements">Announcements</Link>
        <Link href="/materials">Materials</Link>
        <Link href="/enrollment">Enrollment</Link>
        <Link href="/assignments">Assignments</Link>
        <Link href="/submissions">Submissions</Link>
        <Link href="/grades">Grade drafts</Link>
        <Link href="/approvals">Grade approvals</Link>
        <Link href="/results">Published results</Link>
        <Link href="/my-data">My personal data</Link>
        <Link href="/passkeys">Passkeys</Link>
        <Link href="/verify">Verify a transcript</Link>
        <Link href="/security">Security dashboard</Link>
        <Link href="/reports">Reports and oversight</Link>
        <Link href="/privacy">Privacy and retention</Link>
      </header>
      <section className="intro" aria-labelledby="title">
        <p className="eyebrow">KH6000CMD · SECURITY COURSEWORK</p>
        <h1 id="title">
          A secure foundation.
          <br />
          <span>Learning comes next.</span>
        </h1>
        <p className="lead">
          A synthetic-data workspace for building Aegis LMS for Simpsons
          University, a fictional university. The application is not ready for
          real students, staff, or public access.
        </p>
      </section>
      <section className="panel" aria-labelledby="boundary-title">
        <div>
          <p className="eyebrow">FIRST VERTICAL SLICE</p>
          <h2 id="boundary-title">Verify the request boundary</h2>
          <p>
            This check reaches the NestJS backend through the same-origin
            Next.js route and verifies an anonymous, session-bound CSRF
            exchange.
          </p>
        </div>
        <FoundationCheck />
      </section>
      <section className="grid" aria-label="Architecture and delivery status">
        <article>
          <span className="number">01 / PRESENTATION</span>
          <h2>Next.js</h2>
          <p>
            Pages and API requests only. No database credentials or independent
            academic authorization.
          </p>
        </article>
        <article>
          <span className="number">02 / AUTHORITY</span>
          <h2>NestJS</h2>
          <p>
            Backend authority for managed activation and mandatory MFA. Academic
            workflows are not implemented yet.
          </p>
        </article>
        <article>
          <span className="number">03 / PERSISTENCE</span>
          <h2>PostgreSQL</h2>
          <p>
            Private local storage, constrained migrations, separate runtime
            identities and transactional audit/outbox checks.
          </p>
        </article>
      </section>
      <aside>
        <strong>Synthetic data only.</strong> No public registration, real-user
        invitations, cloud provisioning, or deployment is enabled by this
        foundation.
      </aside>
      <footer>
        <span>Aegis LMS / Simpsons University · synthetic data only</span>
        <span>English-first · Arabic-and-English notices</span>
      </footer>
    </main>
  );
}
