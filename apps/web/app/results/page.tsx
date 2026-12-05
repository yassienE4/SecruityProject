import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { ResultsWorkflow } from './results-workflow';

export const metadata: Metadata = { title: 'Results · Aegis LMS' };

export default function ResultsPage() {
  return (
    <AccountShell
      title="Results"
      intro={
        <>
          <p>
            See the marks published to you, with their history, and download
            your transcript.
          </p>
          <Arabic>اطّلع على درجاتك المنشورة وتاريخها، ونزّل كشف درجاتك.</Arabic>
        </>
      }
      about={
        <>
          <p>
            A result appears after an instructor signs off the draft, an
            approver approves it and the instructor publishes it. It appears
            only once your own deadline has passed and every on-time attempt has
            finished scanning. You never see drafts or other students' results.
          </p>
          <p>
            Nobody can edit a published mark. A correction needs one eligible
            person to request it with a reason and a different eligible person
            to approve it. An approved correction adds a new revision, and you
            can still read every earlier revision.
          </p>
          <p>
            If you are withdrawn from a course, its results disappear from this
            page on your next request. Feedback is shown as plain text, exactly
            as written.
          </p>
          <Arabic>
            تظهر النتيجة بعد اعتماد المسودة والموافقة عليها ونشرها، وبعد انتهاء
            موعدك. لا يمكن تعديل الدرجة المنشورة، والتصحيح يحتاج إلى طلب مُعلَّل
            وموافقة شخص آخر، وتبقى الإصدارات السابقة مقروءة لك.
          </Arabic>
        </>
      }
    >
      <section aria-labelledby="transcript-title">
        <h2 id="transcript-title">Transcript</h2>
        <p>
          Your transcript lists the latest published revision of every result on
          this page. Aegis signs each PDF, and anyone can check it on the Verify
          a transcript page.
        </p>
        <p>
          <a href="/api/grades/transcript?format=pdf" download>
            Download transcript (PDF)
          </a>{' '}
          ·{' '}
          <a href="/api/grades/transcript?format=csv" download>
            Download transcript (CSV)
          </a>
        </p>
      </section>
      <ResultsWorkflow />
    </AccountShell>
  );
}
