'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest } from '../account-request';
import { useHydrated } from '../use-hydrated';
import { Arabic } from '../language';

type Announcement = {
  id: string;
  offeringId: string;
  title: string;
  body: string;
  status: 'DRAFT' | 'PUBLISHED' | 'RETIRED';
  version: number;
  createdAt: string;
  publishedAt: string | null;
  retiredAt: string | null;
};

type Page = { items: Announcement[]; next: string | null };
type AuthorOffering = {
  id: string;
  courseCode: string;
  sectionCode: string;
};
type AuthorPage = { items: Announcement[]; offerings: AuthorOffering[] };

function instant(value: string) {
  return new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(new Date(value));
}

/**
 * Reader and author surface. Rendering is deliberately inert: the title and body
 * are children of ordinary semantic elements, so React escapes them into text
 * nodes. No dangerouslySetInnerHTML, no markdown-to-HTML step and no
 * script-bearing attribute is used anywhere on this page.
 */
export function AnnouncementWorkflow() {
  const hydrated = useHydrated();
  const [page, setPage] = useState<Page | null>(null);
  const [managed, setManaged] = useState<AuthorPage | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [denied, setDenied] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const submitting = useRef(false);

  async function loadReader(path = '/api/announcements') {
    const response = await fetch(path, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('Unavailable');
    return (await response.json()) as Page;
  }

  async function loadAuthor() {
    const response = await fetch('/api/announcements/managed', {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: AbortSignal.timeout(15000),
    });
    // A reader with no authoring authority legitimately gets an empty list; a
    // transport or session failure is a different matter and must not be
    // reported as success.
    if (!response.ok) throw new Error('Unavailable');
    return (await response.json()) as AuthorPage;
  }

  async function refresh() {
    try {
      const [nextPage, nextManaged] = await Promise.all([
        loadReader(),
        loadAuthor(),
      ]);
      setPage(nextPage);
      setManaged(nextManaged);
      setDenied(false);
    } catch {
      setPage(null);
      setManaged(null);
      setDenied(true);
    }
  }

  useEffect(() => {
    let cancelled = false;
    void Promise.all([loadReader(), loadAuthor()])
      .then(([nextPage, nextManaged]) => {
        if (cancelled) return;
        setPage(nextPage);
        setManaged(nextManaged);
      })
      .catch(() => {
        if (cancelled) return;
        setDenied(true);
        setFeedback({
          kind: 'error',
          message:
            'Announcements unavailable. You need to take or teach the course. Sign in, then refresh.',
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function act(operation: () => Promise<unknown>, message: string) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await operation();
      await refresh();
      setFeedback({ kind: 'success', message });
    } catch {
      setFeedback({
        kind: 'error',
        message:
          'Change rejected. Your permission, the course or the announcement changed, or you cannot make this change. Refresh the page, then try again.',
      });
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  function submitDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void act(async () => {
      const created = (await accountRequest('/api/announcements', {
        offeringId: String(fields.get('offeringId')),
        title: String(fields.get('title')),
        body: String(fields.get('body')),
      })) as { id: string };
      setSelectedId(created.id);
    }, 'Draft created. Readers see it only after you publish it.');
  }

  function publish(announcement: Announcement) {
    void act(
      () =>
        accountRequest(`/api/announcements/${announcement.id}/publish`, {
          expectedVersion: String(announcement.version),
        }),
      `Published “${announcement.title}” to the course.`,
    );
  }

  function retire(announcement: Announcement) {
    void act(
      () =>
        accountRequest(`/api/announcements/${announcement.id}/retire`, {
          expectedVersion: String(announcement.version),
        }),
      `Retired “${announcement.title}”. Readers can no longer see it. The text and its audit history stay.`,
    );
  }

  const offerable = managed?.offerings ?? [];

  return (
    <div aria-busy={busy || loading}>
      <AccountFeedback feedback={feedback} />
      {loading && <p role="status">Loading announcements…</p>}
      <button
        type="button"
        disabled={busy || loading}
        onClick={() => void act(() => Promise.resolve(), 'Refreshed.')}
      >
        Refresh announcements
      </button>
      {denied && !loading && (
        <p>
          Announcements unavailable. <Link href="/sign-in">Sign in</Link>
        </p>
      )}

      <h2>Your announcements</h2>
      <p>
        Published announcements for the courses you take or teach. If you leave
        a course, its announcements disappear on your next request.
      </p>
      {page && !page.items.length && (
        <p>Your courses have no published announcements yet.</p>
      )}
      {page && page.items.length > 0 && (
        <ul aria-label="Published announcements">
          {page.items.map((announcement) => (
            <li key={announcement.id}>
              <article aria-label={`Announcement ${announcement.title}`}>
                <h3>{announcement.title}</h3>
                <p>
                  <time dateTime={announcement.publishedAt ?? undefined}>
                    {announcement.publishedAt
                      ? instant(announcement.publishedAt)
                      : 'Not published'}
                  </time>{' '}
                  (UTC)
                </p>
                {selectedId === announcement.id ? (
                  <p className="announcement-body">{announcement.body}</p>
                ) : (
                  <p>
                    <button
                      type="button"
                      aria-expanded={false}
                      onClick={() => setSelectedId(announcement.id)}
                    >
                      Read “{announcement.title}”
                    </button>
                  </p>
                )}
              </article>
            </li>
          ))}
        </ul>
      )}
      {page?.next && <p>There are more announcements than this page shows.</p>}

      <h2>Author announcements</h2>
      <p>
        Staff who teach or create content for a course can write its
        announcements. Use plain text, up to 200 characters for the title and
        4,000 for the text. Archived courses accept no new announcements.
      </p>
      <Arabic>
        يستطيع الموظفون الذين يدرّسون المقرر أو يعدّون محتواه كتابة إعلاناته.
        استخدم نصًا عاديًا، حتى ٢٠٠ حرف للعنوان و٤٠٠٠ حرف للنص. المقررات
        المؤرشفة لا تقبل إعلانات جديدة.
      </Arabic>
      {managed && !managed.items.length && (
        <p>You cannot write announcements in any course.</p>
      )}
      {managed && managed.items.length > 0 && (
        <ul aria-label="Announcements you can author">
          {managed.items.map((announcement) => (
            <li key={announcement.id}>
              <article
                aria-label={`Managed announcement ${announcement.title}`}
              >
                <h3>
                  {announcement.title} · {announcement.status}
                </h3>
                <p>{announcement.body}</p>
                {announcement.status === 'DRAFT' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => publish(announcement)}
                  >
                    Publish “{announcement.title}”
                  </button>
                )}
                {announcement.status === 'PUBLISHED' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => retire(announcement)}
                  >
                    Retire “{announcement.title}”
                  </button>
                )}
                {announcement.status === 'RETIRED' && (
                  <p>Retired. The text and its audit history stay.</p>
                )}
              </article>
            </li>
          ))}
        </ul>
      )}
      {managed && managed.items.length === 0 && (
        <p>Choose a course you can write announcements for.</p>
      )}
      <form method="post" onSubmit={submitDraft}>
        <fieldset disabled={!hydrated || busy}>
          <legend>Write a new announcement draft</legend>
          <label htmlFor="announcement-offering">Offering</label>
          <select
            id="announcement-offering"
            name="offeringId"
            required
            aria-describedby="announcement-offering-help"
            defaultValue=""
          >
            <option value="">Choose a course</option>
            {offerable.map((current) => (
              <option key={current.id} value={current.id}>
                {current.courseCode} {current.sectionCode}
              </option>
            ))}
          </select>
          <p id="announcement-offering-help">
            {offerable.length
              ? 'The list shows only courses you teach that are not archived.'
              : 'None of your courses can accept a new announcement.'}
          </p>
          <label htmlFor="announcement-title">Title</label>
          <input
            id="announcement-title"
            name="title"
            required
            maxLength={200}
            aria-describedby="announcement-title-help"
          />
          <p id="announcement-title-help">At most 200 characters.</p>
          <label htmlFor="announcement-body">Announcement text</label>
          <textarea
            id="announcement-body"
            name="body"
            required
            rows={6}
            maxLength={4000}
            aria-describedby="announcement-body-help"
          />
          <p id="announcement-body-help">
            Plain text, at most 4,000 characters. Angle brackets and other
            symbols appear exactly as you type them.
          </p>
          <button type="submit">Create draft</button>
        </fieldset>
      </form>
    </div>
  );
}
