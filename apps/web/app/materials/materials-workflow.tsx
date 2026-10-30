'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountFeedback, type Feedback } from '../account-feedback';
import { accountRequest, formRequest } from '../account-request';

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
  PENDING: 'Pending scan — not publishable',
  CLEAN: 'Clean — may be published',
  REJECTED: 'Rejected by the scanner — never publishable',
  ERROR: 'Scan error — failed closed, not publishable',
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
            'Materials unavailable. Sign in with MFA and a current enrollment or teaching duty for the offering, then refresh. Nothing is shown when authorization cannot be established.',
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
          'Change rejected. Your current authority, membership, offering state, scan verdict or version may have changed, or the attempt was not permitted. Refresh before retrying; no success is assumed.',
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
                ? 'Refused: the upload exceeds the documented 20 MiB file bound or the multipart envelope.'
                : 'Upload refused. Authority, duty or format may not permit this file, and no success is assumed.',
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
            'Upload quarantined and a draft created. The draft stays unpublished until the scanner returns a clean verdict and you publish it.',
        });
      })
      .catch(() => {
        setFeedback({
          kind: 'error',
          message:
            'Upload or draft creation was not confirmed. Refresh before retrying; no accepted file is assumed.',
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
      `Published “${material.title}” to currently eligible readers.`,
    );
  }

  function retire(material: Material) {
    void act(
      () =>
        accountRequest(`/api/materials/${material.id}/retire`, {
          expectedVersion: String(material.version),
        }),
      `Retired “${material.title}”. Readers lose access immediately; the record and its audit history are retained.`,
    );
  }

  const offerable = managed?.offerings ?? [];

  return (
    <div aria-busy={busy || loading}>
      <AccountFeedback feedback={feedback} />
      {loading && <p role="status">Loading your current material access…</p>}
      <button
        type="button"
        disabled={busy || loading}
        onClick={() => void act(() => Promise.resolve(), 'Refreshed.')}
      >
        Refresh materials
      </button>
      {denied && !loading && (
        <p>
          Material access could not be established.{' '}
          <Link href="/sign-in">Sign in with MFA</Link>
        </p>
      )}

      <h2>Your materials</h2>
      <p>
        Published materials of offerings you are currently a member of. Only a
        material that is published and currently clean is offered for download;
        a retired material and one whose stored PDF is no longer clean are
        absent or download-disabled here and refused by the backend.
      </p>
      <p lang="ar" dir="rtl">
        المواد المنشورة للعروض الدراسية التي أنت عضو فيها حاليًا. لا يُعرض
        للتنزيل إلا ما كان منشورًا وسليمًا في الوقت الحالي؛ المادة المسحوبة أو
        التي لم يعد ملفها سليمًا لا تظهر أو يُعطَّل تنزيلها، ويرفضها الخادم
        أيضًا.
      </p>
      {page && !page.items.length && (
        <p>No material is currently published for your offerings.</p>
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
                    No download is offered for this material. Bytes are served
                    only for a published material whose stored PDF is clean now.
                  </p>
                )}
              </article>
            </li>
          ))}
        </ul>
      )}
      {page?.next && (
        <p>
          More materials are published than fit on this page. Use the API cursor
          to continue; the cursor never widens your scope.
        </p>
      )}

      <h2>Manage materials</h2>
      <p>
        Only staff holding a current material action in this offering and a live
        teaching or content duty can upload, publish or retire here. Uploading
        creates a draft over one quarantined PDF; publishing is a separate
        reviewed step that refuses anything the scanner has not marked clean.
        Archived offerings are read-only for new material but still allow
        retirement.
      </p>
      <p lang="ar" dir="rtl">
        لا يمكن للموظفين الذين يملكون صلاحية مادة سارية في هذا العرض ولديهم مهمة
        تعليمية أو محتوى سارية فقط الرفع أو النشر أو السحب هنا. الرفع ينشئ مسودة
        مرتبطة بملف PDF محجوز، والنشر خطوة منفصلة ترفض أي ملف لم يمنحه الفاحص
        حالة سليمة. العروض المؤرشفة للقراءة فقط ولا تقبل مواد جديدة، لكنها تسمح
        بالسحب.
      </p>
      {managed && !managed.items.length && (
        <p>
          You have no current material authority in any offering you teach or
          support.
        </p>
      )}
      {managed && managed.items.length > 0 && (
        <ul aria-label="Materials you can author">
          {managed.items.map((material) => (
            <li key={material.id}>
              <article aria-label={`Managed material ${material.title}`}>
                <h3>
                  {material.title} — {material.status}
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
                    Retired. The record, its file link and its audit history are
                    retained; only reader access is withdrawn.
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
        {limits ? `, at most ${mebibytes(limits.maxPdfBytes)}` : ''}. The stored
        name is random and exclusive; the declared name is display metadata and
        path separators or a non-PDF extension are refused rather than repaired.
      </p>
      <p lang="ar" dir="rtl">
        النوع المقبول: {limits?.accepted ?? 'application/pdf'}
        {limits ? ` وبحد أقصى ${mebibytes(limits.maxPdfBytes)}` : ''}. الاسم
        المخزَّن عشوائي وحصري، والاسم المعلن بيانات عرض فقط، وتُرفض الفواصل
        والامتدادات غير الخاصة بـ PDF بدل إصلاحها.
      </p>
      {offerable.length === 0 ? (
        <p>
          No offering you currently teach or support can accept a new material.
        </p>
      ) : (
        <form onSubmit={uploadDraft}>
          <fieldset disabled={busy}>
            <legend>Upload for an offering you teach or support</legend>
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
              Exactly one PDF, at most 20&nbsp;MiB. Nothing is executed,
              converted or extracted.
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
                  <p>
                    This receipt can never be published and no download is
                    offered for it.
                  </p>
                )}
              </article>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
