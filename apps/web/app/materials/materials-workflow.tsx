'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest, formRequest } from '../account-request';
import { Arabic } from '../language';

type Material = {
  id: string;
  offeringId: string;
  title: string;
  status: 'DRAFT' | 'PUBLISHED' | 'RETIRED';
  version: number;
  createdAt: string;
  publishedAt: string | null;
  retiredAt: string | null;
  fileName: string;
  byteSize: number;
  downloadable: boolean;
};

type Offering = {
  id: string;
  courseCode: string | null;
  sectionCode: string | null;
};

type ReaderPage = { items: Material[]; next: string | null };
type ManagedPage = { items: Material[]; offerings: Offering[] };
type Upload = {
  id: string;
  offeringId: string;
  originalFilename: string;
  byteSize: number;
  status: 'PENDING' | 'CLEAN' | 'REJECTED' | 'ERROR';
  receivedAt: string;
  scannedAt: string | null;
  failureReason: string | null;
  materialId: string | null;
  publishable: boolean;
};
type UploadPage = { items: Upload[] };

/**
 * Status wording is fixed here rather than derived from the raw enum, so the
 * uploader reads what the state *means*: pending is not publishable, rejected is
 * not a resubmission and error is not a pass.
 */
const uploadLabels: Record<Upload['status'], string> = {
  PENDING: 'Waiting for the virus scan, not publishable',
  CLEAN: 'Clean, may be published',
  REJECTED: 'Rejected by the scanner, never publishable',
  ERROR: 'Scan error, not publishable',
};

function instant(value: string | null) {
  if (!value) return 'not yet';
  return new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(new Date(value));
}

function mebibytes(bytes: number) {
  if (bytes < 1024 * 1024) return `${bytes.toLocaleString('en-GB')} bytes`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function offeringLabel(offering: Offering) {
  if (offering.courseCode && offering.sectionCode)
    return `${offering.courseCode} ${offering.sectionCode}`;
  return `Offering ${offering.id}`;
}

/**
 * Reader and staff surface.
 *
 * Reading and authoring are separate backend routes with separate predicates
 * (`learning.read` against a live membership, `material.*` against a live
 * teaching/content duty), so a reader with no authoring authority legitimately
 * gets an empty authoring page rather than an error. Nothing on this page
 * decides access: every button reaches a Nest route that re-derives the whole
 * decision, and every download is a backend attachment built from a re-read
 * clean receipt.
 */
export function MaterialsWorkflow() {
  const [page, setPage] = useState<ReaderPage | null>(null);
  const [managed, setManaged] = useState<ManagedPage | null>(null);
  const [uploads, setUploads] = useState<UploadPage | null>(null);
  const [limits, setLimits] = useState<{
    maxPdfBytes: number;
    accepted: string;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [denied, setDenied] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const submitting = useRef(false);

  const read = {
    cache: 'no-store' as const,
    credentials: 'same-origin' as const,
  };

  async function load(signal?: AbortSignal) {
    const options = {
      ...read,
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
    };
    const [reader, author, intake, documented] = await Promise.all([
      fetch('/api/materials', options),
      fetch('/api/materials/managed', options),
      fetch('/api/materials/uploads', options),
      fetch('/api/materials/limits', options),
    ]);
    if (!reader.ok || !author.ok || !intake.ok) throw new Error('Unavailable');
    const [nextReader, nextAuthor, nextIntake] = (await Promise.all([
      reader.json(),
      author.json(),
      intake.json(),
    ])) as [ReaderPage, ManagedPage, UploadPage];
    if (documented.ok) setLimits(await documented.json());
    if (!signal?.aborted) {
      setPage(nextReader);
      setManaged(nextAuthor);
      setUploads(nextIntake);
      setDenied(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal)
      .catch(() => {
        if (controller.signal.aborted) return;
        setDenied(true);
        setFeedback({
          kind: 'error',
          message:
            'Materials unavailable. You need to take or teach the course. Sign in, then refresh.',
        });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  // A scan settles asynchronously in the worker, so a pending receipt would
  // otherwise look stuck. Poll only while something is pending; this is a status
  // display, never an authorization shortcut.
  const pending = (uploads?.items ?? []).filter(
    (item) => item.status === 'PENDING',
  ).length;
  useEffect(() => {
    if (pending === 0) return;
    const controller = new AbortController();
    const timer = setInterval(() => {
      void load(controller.signal).catch(() => undefined);
    }, 2000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [pending]);

  async function act(operation: () => Promise<unknown>, message: string) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await operation();
      await load();
      setFeedback({ kind: 'success', message });
    } catch {
      setFeedback({
        kind: 'error',
        message:
          'Change rejected. Your permission, the course, the scan result or the material changed, or you cannot make this change. Refresh the page, then try again.',
      });
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  function uploadDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const file = fields.get('file');
    const title = String(fields.get('title') ?? '').trim();
    const offeringId = String(fields.get('offeringId') ?? '');
    if (!(file instanceof File) || file.size === 0) {
      setFeedback({ kind: 'error', message: 'Choose a PDF file to upload.' });
      return;
    }
    // A cheap pre-check only; the backend re-reads the stored bytes and decides.
    if (limits && file.size > limits.maxPdfBytes) {
      setFeedback({
        kind: 'error',
        message: `That file is ${mebibytes(file.size)}. One PDF may be at most ${mebibytes(limits.maxPdfBytes)}.`,
      });
      return;
    }
    if (!title) {
      setFeedback({ kind: 'error', message: 'Enter a material title.' });
      return;
    }
    const body = new FormData();
    body.set('offeringId', offeringId);
    // The transport filename is display metadata only: it never becomes a path,
    // a URL or a scanner argument.
    body.set('file', file, file.name);
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    void formRequest('/api/materials/upload', body)
      .then(async ({ status, result }) => {
        if (status !== 201) {
          setFeedback({
            kind: 'error',
            message:
              status === 413
                ? 'Refused. The file is larger than 20 MiB.'
                : 'Upload refused. You cannot upload to this course, or the file is not a PDF.',
          });
          return;
        }
        const fileId =
          typeof result === 'object' && result !== null && 'id' in result
            ? String(result.id)
            : '';
        // The receipt is deliberately created before the draft so the draft can
        // only ever reference a real intake row. Publication stays a separate
        // reviewed step and will refuse anything the scanner has not cleared.
        await accountRequest('/api/materials', { offeringId, fileId, title });
        form.reset();
        await load();
        setFeedback({
          kind: 'success',
          message:
            'Upload quarantined and a draft created. You can publish the draft once the virus scan finds the file clean.',
        });
      })
      .catch(() => {
        setFeedback({
          kind: 'error',
          message:
            'The server did not confirm the upload. Refresh the page to see whether it arrived before you try again.',
        });
      })
      .finally(() => {
        submitting.current = false;
        setBusy(false);
      });
  }

  function publish(material: Material) {
    void act(
      () =>
        accountRequest(`/api/materials/${material.id}/publish`, {
          expectedVersion: String(material.version),
        }),
      `Published “${material.title}” to the course.`,
    );
  }

  function retire(material: Material) {
    void act(
      () =>
        accountRequest(`/api/materials/${material.id}/retire`, {
          expectedVersion: String(material.version),
        }),
      `Retired “${material.title}”. Readers lose access at once. The record and its audit history stay.`,
    );
  }

  const offerable = managed?.offerings ?? [];

  return (
    <div aria-busy={busy || loading}>
      <AccountFeedback feedback={feedback} />
      {loading && <p role="status">Loading materials…</p>}
      <button
        type="button"
        disabled={busy || loading}
        onClick={() => void act(() => Promise.resolve(), 'Refreshed.')}
      >
        Refresh materials
      </button>
      {denied && !loading && (
        <p>
          Materials unavailable. <Link href="/sign-in">Sign in</Link>
        </p>
      )}

      <h2>Your materials</h2>
      <p>
        Published materials for the courses you take or teach. You can download
        a material while it is published and its file is clean.
      </p>
      <Arabic>
        المواد المنشورة للمقررات التي تدرسها أو تدرّسها. يمكنك تنزيل المادة ما
        دامت منشورة وملفها سليمًا.
      </Arabic>
      {page && !page.items.length && (
        <p>Your courses have no published materials yet.</p>
      )}
      {page && page.items.length > 0 && (
        <ul aria-label="Published teaching materials">
          {page.items.map((material) => (
            <li key={material.id}>
              <article aria-label={`Material ${material.title}`}>
                <h3>{material.title}</h3>
                <p>
                  {material.fileName} · {mebibytes(material.byteSize)} ·
                  published{' '}
                  <time dateTime={material.publishedAt ?? undefined}>
                    {instant(material.publishedAt)}
                  </time>{' '}
                  (UTC)
                </p>
                {material.downloadable ? (
                  <a href={`/api/materials/${material.id}/download`} download>
                    Download {material.fileName}
                  </a>
                ) : (
                  <p>
                    You cannot download this material, because its file is not
                    clean.
                  </p>
                )}
              </article>
            </li>
          ))}
        </ul>
      )}
      {page?.next && <p>There are more materials than this page shows.</p>}

      <h2>Manage materials</h2>
      <p>
        Staff who teach or create content for a course can upload, publish and
        retire its materials. Uploading creates an unpublished draft. You can
        publish it once the virus scan finds the file clean. Archived courses
        accept no new materials, but you can still retire old ones.
      </p>
      <Arabic>
        يستطيع الموظفون الذين يدرّسون المقرر أو يعدّون محتواه رفع المواد ونشرها
        وسحبها. الرفع ينشئ مسودة غير منشورة، ويمكن نشرها بعد أن يجد الفحص الملف
        سليمًا. المقررات المؤرشفة لا تقبل مواد جديدة، لكن يمكن سحب المواد
        القديمة.
      </Arabic>
      {managed && !managed.items.length && (
        <p>You cannot manage materials in any course.</p>
      )}
      {managed && managed.items.length > 0 && (
        <ul aria-label="Materials you can author">
          {managed.items.map((material) => (
            <li key={material.id}>
              <article aria-label={`Managed material ${material.title}`}>
                <h3>
                  {material.title} · {material.status}
                </h3>
                <p>
                  {material.fileName} · {mebibytes(material.byteSize)}
                </p>
                {material.status === 'DRAFT' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => publish(material)}
                  >
                    Publish “{material.title}”
                  </button>
                )}
                {material.status === 'PUBLISHED' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => retire(material)}
                  >
                    Retire “{material.title}”
                  </button>
                )}
                {material.status === 'RETIRED' && (
                  <p>
                    Retired. Readers can no longer see it. The record and its
                    audit history stay.
                  </p>
                )}
              </article>
            </li>
          ))}
        </ul>
      )}

      <h2>Upload a PDF and draft a material</h2>
      <p>
        Accepted type: {limits?.accepted ?? 'application/pdf'}
        {limits ? `, at most ${mebibytes(limits.maxPdfBytes)}` : ''}. Aegis
        stores the file under a random name. Names with slashes or without .pdf
        are refused.
      </p>
      <Arabic>
        النوع المقبول: {limits?.accepted ?? 'application/pdf'}
        {limits ? ` وبحد أقصى ${mebibytes(limits.maxPdfBytes)}` : ''}. يُخزَّن
        الملف باسم عشوائي، وتُرفض الأسماء التي تحتوي على شرطة مائلة أو لا تنتهي
        بـ ‎.pdf.
      </Arabic>
      {offerable.length === 0 ? (
        <p>None of your courses can accept a new material.</p>
      ) : (
        <form onSubmit={uploadDraft}>
          <fieldset disabled={busy}>
            <legend>Upload for a course you teach</legend>
            <label htmlFor="material-offering">Offering</label>
            <select
              id="material-offering"
              name="offeringId"
              required
              defaultValue={offerable[0]?.id}
            >
              {offerable.map((offering) => (
                <option key={offering.id} value={offering.id}>
                  {offeringLabel(offering)}
                </option>
              ))}
            </select>
            <label htmlFor="material-title">Title</label>
            <input
              id="material-title"
              name="title"
              required
              maxLength={200}
              aria-describedby="material-title-help"
            />
            <p id="material-title-help">At most 200 characters.</p>
            <label htmlFor="material-file">PDF file</label>
            <input
              id="material-file"
              name="file"
              type="file"
              required
              accept="application/pdf,.pdf"
              aria-describedby="material-file-help"
            />
            <p id="material-file-help">
              One PDF, at most 20&nbsp;MiB. Aegis never runs, converts or
              unpacks the file.
            </p>
            <button type="submit">Upload and create draft</button>
          </fieldset>
        </form>
      )}

      <h2>Your uploads</h2>
      {uploads && !uploads.items.length && <p>No visible uploads yet.</p>}
      {uploads && uploads.items.length > 0 && (
        <ul aria-label="Material upload receipts">
          {uploads.items.map((upload) => (
            <li key={upload.id}>
              <article aria-label={`Upload ${upload.originalFilename}`}>
                <h3>{upload.originalFilename}</h3>
                <p>
                  {uploadLabels[upload.status]} · {mebibytes(upload.byteSize)} ·
                  received{' '}
                  <time dateTime={upload.receivedAt}>
                    {instant(upload.receivedAt)}
                  </time>
                  {upload.scannedAt && (
                    <>
                      {' '}
                      · scanned{' '}
                      <time dateTime={upload.scannedAt}>
                        {instant(upload.scannedAt)}
                      </time>
                    </>
                  )}
                </p>
                {upload.failureReason && (
                  <p>Failure reason: {upload.failureReason}</p>
                )}
                {upload.status !== 'CLEAN' && (
                  <p>This file can never be published or downloaded.</p>
                )}
              </article>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
