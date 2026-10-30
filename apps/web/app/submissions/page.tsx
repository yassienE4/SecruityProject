import { AccountShell } from '../account-shell';
import { SubmissionWorkflow } from './submission-workflow';

export default function SubmissionsPage() {
  return (
    <AccountShell title="Submission attempts and eligibility">
      <p>
        Synthetic fixtures only. A student submits individual PDFs to one
        assignment, sees every retained attempt and its scan state, and the
        backend deterministically selects the latest timely clean attempt. Nest
        is the only authority: it re-checks the session, grant and live
        enrollment, records the receipt only after the complete bounded upload
        is durable, and writes the attempt with its audit record in the same
        transaction.
      </p>
      <p lang="ar" dir="rtl">
        بيانات اصطناعية فقط. يسلّم الطالب ملفات PDF فردية لمهمة واحدة، ويرى كل
        محاولة محفوظة وحالة فحصها، ويختار الخادم بشكل حتمي أحدث محاولة نظيفة في
        موعدها. الخادم هو المرجع الوحيد: يتحقق من الجلسة والصلاحية والتسجيل، ولا
        يسجّل الإيصال إلا بعد اكتمال التحميل المحدود وثباته، ويكتب المحاولة مع
        سجل التدقيق في المعاملة نفسها.
      </p>
      <p>
        Timeliness uses the server&apos;s receipt time of the <em>complete</em>{' '}
        upload against your effective deadline (your extension if one exists,
        otherwise the assignment deadline). Your browser clock and the time you
        started uploading decide nothing. A timely upload may finish scanning
        after the deadline, and a later pending or rejected attempt never erases
        an earlier clean one: selection is the latest timely clean attempt, and
        a rejection grants no extension.
      </p>
      <p>
        Publication of a result is held while any relevant timely attempt is
        still pending its scan. Unclean bytes — pending, rejected or errored —
        are never downloadable by anyone, including the uploader and staff.
      </p>
      <SubmissionWorkflow />
    </AccountShell>
  );
}
