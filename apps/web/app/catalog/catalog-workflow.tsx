'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest } from '../account-request';

type Organization = {
  id: string;
  parentId: string | null;
  kind: 'UNIVERSITY' | 'FACULTY' | 'DEPARTMENT';
  code: string;
  name: string;
  version: number;
};
type Term = {
  id: string;
  code: string;
  name: string;
  startsAt: string;
  endsAt: string;
  timeZone: string;
  status: string;
  version: number;
};
type Course = {
  id: string;
  departmentId: string;
  code: string;
  title: string;
  description: string;
  active: boolean;
  version: number;
};
type Offering = {
  id: string;
  courseId: string;
  courseCode: string;
  courseTitle: string;
  termId: string;
  termCode: string;
  timeZone: string;
  startsAt: string;
  endsAt: string;
  orgUnitId: string;
  sectionCode: string;
  status: string;
  version: number;
};
type Catalog = {
  syntheticOnly: boolean;
  organizations: Organization[];
  terms: Term[];
  courses: Course[];
  offerings: Offering[];
};

const nextTransitions: Record<string, string | undefined> = {
  DRAFT: 'OPEN',
  OPEN: 'CLOSED',
  CLOSED: 'ARCHIVED',
};

/**
 * Renders a stored UTC instant in an explicit IANA zone. The browser default is
 * never used, so a viewer in another zone still reads the registrar's term
 * window.
 */
function zonedInstant(instant: string, timeZone: string) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZoneName: 'short',
  }).format(new Date(instant));
}

export function CatalogWorkflow() {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const submitting = useRef(false);

  async function load(signal?: AbortSignal) {
    const response = await fetch('/api/catalog', {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('Unavailable');
    const next: Catalog = await response.json();
    if (!signal?.aborted) setCatalog(next);
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal)
      .catch(() => {
        if (!controller.signal.aborted)
          setFeedback({
            kind: 'error',
            message:
              'Catalog unavailable. Sign in with MFA and current delegated catalog authority, then refresh.',
          });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  async function act(operation: () => Promise<unknown>, message: string) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await operation();
      setCatalog(null);
      await load();
      setFeedback({ kind: 'success', message });
    } catch {
      setCatalog(null);
      setFeedback({
        kind: 'error',
        message:
          'Change rejected. Authority, scope, lifecycle state or version may have changed, or the archived record is read-only. Refresh before retrying; no success is assumed.',
      });
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  function submitOrganization(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void act(
      () =>
        accountRequest('/api/catalog/organizations', {
          parentId: String(fields.get('parentId')),
          kind: String(fields.get('kind')),
          code: String(fields.get('code')),
          name: String(fields.get('name')),
        }),
      'Organization created with its authorization projection and an audit record.',
    );
  }

  function renameOrganization(organization: Organization, name: string) {
    void act(
      () =>
        accountRequest(`/api/catalog/organizations/${organization.id}/update`, {
          name,
          expectedVersion: String(organization.version),
        }),
      `Renamed ${organization.code}.`,
    );
  }

  function submitTerm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const startsAt = new Date(String(fields.get('startsAt')));
    const endsAt = new Date(String(fields.get('endsAt')));
    if (
      !Number.isFinite(startsAt.getTime()) ||
      !Number.isFinite(endsAt.getTime())
    )
      return;
    void act(
      () =>
        accountRequest('/api/catalog/terms', {
          code: String(fields.get('code')),
          name: String(fields.get('name')),
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
          timeZone: String(fields.get('timeZone')),
        }),
      'Term created as planned. Stored as UTC; rendered in the declared zone.',
    );
  }

  function advanceTerm(term: Term, status: 'ACTIVE' | 'CLOSED') {
    void act(
      () =>
        accountRequest(`/api/catalog/terms/${term.id}/update`, {
          status,
          expectedVersion: String(term.version),
        }),
      `Term ${term.code} moved to ${status.toLowerCase()}.`,
    );
  }

  function submitCourse(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void act(
      () =>
        accountRequest('/api/catalog/courses', {
          departmentId: String(fields.get('departmentId')),
          code: String(fields.get('code')),
          title: String(fields.get('title')),
          description: String(fields.get('description')),
        }),
      'Catalog course created in the selected department.',
    );
  }

  function submitOffering(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void act(
      () =>
        accountRequest('/api/catalog/offerings', {
          courseId: String(fields.get('courseId')),
          termId: String(fields.get('termId')),
          sectionCode: String(fields.get('sectionCode')),
        }),
      'Offering created as a draft. Repeats of the same course need a new section and term.',
    );
  }

  function advanceOffering(offering: Offering, to: string) {
    void act(
      () =>
        accountRequest(`/api/catalog/offerings/${offering.id}/lifecycle`, {
          to,
          expectedVersion: String(offering.version),
        }),
      `Offering ${offering.courseCode} ${offering.sectionCode} moved to ${to.toLowerCase()}.`,
    );
  }

  const departments = (catalog?.organizations ?? []).filter(
    (organization) => organization.kind === 'DEPARTMENT',
  );
  const faculties = (catalog?.organizations ?? []).filter(
    (organization) => organization.kind === 'FACULTY',
  );
  // A new offering needs an open term and an active catalog course; the server
  // refuses anything else and this only avoids a pointless submission.
  const openTerms = (catalog?.terms ?? []).filter(
    (term) => term.status === 'ACTIVE',
  );
  const activeCourses = (catalog?.courses ?? []).filter(
    (course) => course.active,
  );

  return (
    <div aria-busy={busy || loading}>
      <AccountFeedback feedback={feedback} />
      {loading && <p role="status">Loading current catalog authority…</p>}
      <button
        type="button"
        disabled={busy || loading}
        onClick={() =>
          void act(
            () => Promise.resolve(),
            'Current catalog and lifecycle state refreshed.',
          )
        }
      >
        Refresh current catalog
      </button>
      {!catalog && !loading && (
        <p>
          <Link href="/sign-in">Sign in with MFA</Link>
        </p>
      )}
      {catalog && (
        <>
          <h2>Organizations</h2>
          <p>
            Each node is an immutable identity. A move fails closed while any
            live delegation, scope or offering still points at either side.
          </p>
          {!catalog.organizations.length && <p>No visible organizations.</p>}
          <ul aria-label="Visible organizations">
            {catalog.organizations.map((organization) => (
              <li key={organization.id}>
                {organization.kind} {organization.code} — {organization.name}
              </li>
            ))}
          </ul>
          <form onSubmit={submitOrganization}>
            <fieldset disabled={busy}>
              <legend>Add an organization unit</legend>
              <label htmlFor="catalog-parent">Parent unit</label>
              <select id="catalog-parent" name="parentId" required>
                <option value="">Choose a parent</option>
                {catalog.organizations.map((organization) => (
                  <option key={organization.id} value={organization.id}>
                    {organization.kind} {organization.code}
                  </option>
                ))}
              </select>
              <label htmlFor="catalog-org-kind">Unit kind</label>
              <select id="catalog-org-kind" name="kind" required>
                <option value="FACULTY">FACULTY</option>
                <option value="DEPARTMENT">DEPARTMENT</option>
              </select>
              <label htmlFor="catalog-org-code">Unit code</label>
              <input
                id="catalog-org-code"
                name="code"
                required
                pattern="[A-Z0-9][A-Z0-9-]{0,31}"
                aria-describedby="catalog-org-code-help"
              />
              <p id="catalog-org-code-help">
                Upper-case letters, digits and hyphens only. The code is part of
                the immutable identity.
              </p>
              <label htmlFor="catalog-org-name">Unit name</label>
              <input
                id="catalog-org-name"
                name="name"
                required
                maxLength={120}
              />
              <button type="submit">Create organization unit</button>
            </fieldset>
          </form>
          {departments.length > 0 && (
            <>
              <h3>Rename a unit</h3>
              <ul aria-label="Rename organization units">
                {catalog.organizations.map((organization) => (
                  <li key={organization.id}>
                    <form
                      onSubmit={(event) => {
                        event.preventDefault();
                        const data = new FormData(event.currentTarget);
                        renameOrganization(
                          organization,
                          String(data.get('name')),
                        );
                      }}
                    >
                      <fieldset disabled={busy}>
                        <legend>
                          {organization.kind} {organization.code}
                        </legend>
                        <label htmlFor={`catalog-rename-${organization.id}`}>
                          Name for {organization.code}
                        </label>
                        <input
                          id={`catalog-rename-${organization.id}`}
                          name="name"
                          required
                          maxLength={120}
                          defaultValue={organization.name}
                        />
                        <button type="submit">
                          Rename {organization.code}
                        </button>
                      </fieldset>
                    </form>
                  </li>
                ))}
              </ul>
            </>
          )}

          <h2>Academic terms</h2>
          <p>
            Terms store UTC instants and render in the declared IANA zone. A
            term starts planned, becomes active and then closes permanently.
          </p>
          {!catalog.terms.length && <p>No visible terms.</p>}
          <ul aria-label="Academic terms">
            {catalog.terms.map((term) => (
              <li key={term.id}>
                <article aria-label={`Term ${term.code}`}>
                  <h3>
                    {term.code} — {term.status}
                  </h3>
                  <p>
                    <time dateTime={term.startsAt}>
                      {zonedInstant(term.startsAt, term.timeZone)}
                    </time>{' '}
                    to{' '}
                    <time dateTime={term.endsAt}>
                      {zonedInstant(term.endsAt, term.timeZone)}
                    </time>{' '}
                    ({term.timeZone})
                  </p>
                  {term.status === 'PLANNED' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => advanceTerm(term, 'ACTIVE')}
                    >
                      Activate {term.code}
                    </button>
                  )}
                  {term.status === 'ACTIVE' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => advanceTerm(term, 'CLOSED')}
                    >
                      Close {term.code}
                    </button>
                  )}
                </article>
              </li>
            ))}
          </ul>
          <form onSubmit={submitTerm}>
            <fieldset disabled={busy}>
              <legend>Create an academic term</legend>
              <label htmlFor="catalog-term-code">Term code</label>
              <input
                id="catalog-term-code"
                name="code"
                required
                pattern="[A-Z0-9][A-Z0-9-]{0,31}"
              />
              <label htmlFor="catalog-term-name">Term name</label>
              <input
                id="catalog-term-name"
                name="name"
                required
                maxLength={120}
              />
              <label htmlFor="catalog-term-start">
                Starts at (your local time)
              </label>
              <input
                id="catalog-term-start"
                name="startsAt"
                type="datetime-local"
                required
              />
              <label htmlFor="catalog-term-end">
                Ends at (your local time)
              </label>
              <input
                id="catalog-term-end"
                name="endsAt"
                type="datetime-local"
                required
              />
              <label htmlFor="catalog-term-zone">
                Display time zone (IANA)
              </label>
              <input
                id="catalog-term-zone"
                name="timeZone"
                required
                defaultValue="Europe/Berlin"
                aria-describedby="catalog-term-zone-help"
              />
              <p id="catalog-term-zone-help">
                An explicit IANA name such as Europe/Berlin. It is immutable
                after creation and is the only zone used to render the term
                window.
              </p>
              <button type="submit">Create term</button>
            </fieldset>
          </form>

          <h2>Catalog courses</h2>
          <p>
            A course is catalog identity, not a delivery. It belongs to one
            department and cannot leave it while offerings exist.
          </p>
          {!catalog.courses.length && <p>No visible courses.</p>}
          <ul aria-label="Catalog courses">
            {catalog.courses.map((course) => (
              <li key={course.id}>
                {course.code} — {course.title}
                {course.active ? '' : ' (inactive)'}
              </li>
            ))}
          </ul>
          <form onSubmit={submitCourse}>
            <fieldset disabled={busy}>
              <legend>Create a catalog course</legend>
              <label htmlFor="catalog-course-department">Department</label>
              <select
                id="catalog-course-department"
                name="departmentId"
                required
              >
                <option value="">Choose a department</option>
                {departments.map((department) => (
                  <option key={department.id} value={department.id}>
                    {department.code} — {department.name}
                  </option>
                ))}
              </select>
              <label htmlFor="catalog-course-code">Course code</label>
              <input
                id="catalog-course-code"
                name="code"
                required
                pattern="[A-Z0-9][A-Z0-9-]{0,31}"
              />
              <label htmlFor="catalog-course-title">Course title</label>
              <input
                id="catalog-course-title"
                name="title"
                required
                maxLength={200}
              />
              <label htmlFor="catalog-course-description">Description</label>
              <textarea
                id="catalog-course-description"
                name="description"
                maxLength={2000}
                rows={3}
              />
              <button type="submit">Create course</button>
            </fieldset>
          </form>

          <h2>Term-specific offerings</h2>
          <p>
            An offering is one delivery in one term. A repeat is a separate
            offering and never replaces an earlier result. New offerings start
            as drafts and only move forward one reviewed step at a time.
          </p>
          {!catalog.offerings.length && <p>No visible offerings.</p>}
          <ul aria-label="Offering lifecycle">
            {catalog.offerings.map((offering) => {
              const next = nextTransitions[offering.status];
              return (
                <li key={offering.id}>
                  <article aria-label={`Offering ${offering.id}`}>
                    <h3>
                      {offering.courseCode} {offering.sectionCode} —{' '}
                      {offering.status}
                    </h3>
                    <p>
                      {offering.courseTitle} · {offering.termCode} ·{' '}
                      <time dateTime={offering.startsAt}>
                        {zonedInstant(offering.startsAt, offering.timeZone)}
                      </time>
                    </p>
                    {next ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => advanceOffering(offering, next)}
                      >
                        Move to {next.toLowerCase()}
                      </button>
                    ) : (
                      <p>Archived and read-only.</p>
                    )}
                  </article>
                </li>
              );
            })}
          </ul>
          <form onSubmit={submitOffering}>
            <fieldset disabled={busy}>
              <legend>Create an offering</legend>
              <label htmlFor="catalog-offering-course">Catalog course</label>
              <select id="catalog-offering-course" name="courseId" required>
                <option value="">Choose an active course</option>
                {activeCourses.map((course) => (
                  <option key={course.id} value={course.id}>
                    {course.code} — {course.title}
                  </option>
                ))}
              </select>
              <label htmlFor="catalog-offering-term">Term</label>
              <select id="catalog-offering-term" name="termId" required>
                <option value="">Choose an active term</option>
                {openTerms.map((term) => (
                  <option key={term.id} value={term.id}>
                    {term.code} — {term.name}
                  </option>
                ))}
              </select>
              <label htmlFor="catalog-offering-section">Section code</label>
              <input
                id="catalog-offering-section"
                name="sectionCode"
                required
                pattern="[A-Z0-9][A-Z0-9-]{0,15}"
                aria-describedby="catalog-offering-section-help"
              />
              <p id="catalog-offering-section-help">
                Unique within the course and term. It is fixed once the offering
                opens.
              </p>
              <button type="submit">Create draft offering</button>
            </fieldset>
          </form>
          {faculties.length === 0 && (
            <p>
              No faculty is visible, so no department can be created from this
              delegated scope.
            </p>
          )}
        </>
      )}
    </div>
  );
}
