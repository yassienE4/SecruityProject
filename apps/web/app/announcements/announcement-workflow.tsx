'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest } from '../account-request';
import { useHydrated } from '../use-hydrated';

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
            'Announcements unavailable. Sign in with MFA and a current enrollment or teaching duty for the offering, then refresh. Nothing is shown when authorization cannot be established.',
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
          'Change rejected. Your current authority, membership, offering state or version may have changed, or the attempt was not permitted. Refresh before retrying; no success is assumed.',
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
    }, 'Draft created. It is not visible to readers until you publish it.');
  }

  function publish(announcement: Announcement) {
    void act(
      () =>
        accountRequest(`/api/announcements/${announcement.id}/publish`, {
          expectedVersion: String(announcement.version),
        }),
      `Published “${announcement.title}” to currently eligible readers.`,
    );
  }

  function retire(announcement: Announcement) {
    void act(
      () =>
        accountRequest(`/api/announcements/${announcement.id}/retire`, {
          expectedVersion: String(announcement.version),
        }),
      `Retired “${announcement.title}”. The text and its audit history are retained; it is only withdrawn from readers.`,
    );
  }

  const offerable = managed?.offerings ?? [];

  return (
    <div aria-busy={busy || loading}>
      <AccountFeedback feedback={feedback} />
      {loading && (
        <p role="status">Loading your current announcement access…</p>
      )}
      <button
        type="button"
        disabled={busy || loading}
        onClick={() => void act(() => Promise.resolve(), 'Refreshed.')}
      >
        Refresh announcements
      </button>
      {denied && !loading && (
        <p>
          Announcement access could not be established.{' '}
          <Link href="/sign-in">Sign in with MFA</Link>
        </p>
      )}

      <h2>Your announcements</h2>
      <p>
        Published announcements of offerings you are currently a member of. A
        withdrawn enrollment or ended teaching duty removes them here on the
        next request.
      </p>
      {page && !page.items.length && (
        <p>No announcement is currently published for your offerings.</p>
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
      {page?.next && (
        <p>
          More announcements are published than fit on this page. Use the API
          cursor to continue; the cursor never widens your scope.
        </p>
      )}

      <h2>Author announcements</h2>
      <p>
        Only staff with a current announcement action in this offering and a
        live teaching or content duty can author here. Plain text only, at most
        200 characters of title and 4,000 of body. Archived offerings are
        read-only for new announcements.
      </p>
      <p lang="ar" dir="rtl">
        يمكن للموظفين الذين يملكون صلاحية الإعلان في هذا العرض ولديهم مهمة
        تعليمية أو محتوى سارية فقط الكتابة هنا. نص عادي فقط: عنوان حتى ٢٠٠ حرف
        ونص حتى ٤٠٠٠ حرف. العروض المؤرشفة للقراءة فقط ولا تقبل إعلانات جديدة.
      </p>
      {managed && !managed.items.length && (
        <p>
          You have no current announcement authority in any offering you teach
          or support.
        </p>
      )}
      {managed && managed.items.length > 0 && (
        <ul aria-label="Announcements you can author">
          {managed.items.map((announcement) => (
            <li key={announcement.id}>
              <article
                aria-label={`Managed announcement ${announcement.title}`}
              >
                <h3>
                  {announcement.title} — {announcement.status}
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
                  <p>Retired. The text and its audit history are retained.</p>
                )}
              </article>
            </li>
          ))}
        </ul>
      )}
      {managed && managed.items.length === 0 && (
        <p>
          The offering identifier below must come from an offering you can
          currently author in.
        </p>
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
            <option value="">Choose an offering you can author in</option>
            {offerable.map((current) => (
              <option key={current.id} value={current.id}>
                {current.courseCode} {current.sectionCode}
              </option>
            ))}
          </select>
          <p id="announcement-offering-help">
            {offerable.length
              ? 'Only offerings you currently teach or support, and that are not archived, are offered here.'
              : 'No offering you currently teach or support can accept a new announcement.'}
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
            Plain text only, at most 4,000 characters. Angle brackets and other
            symbols are stored and displayed literally, never as markup.
          </p>
          <button type="submit">Create draft</button>
        </fieldset>
      </form>
    </div>
  );
}
