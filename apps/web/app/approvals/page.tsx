import { AccountShell } from '../account-shell';
import { GradeApprovalWorkflow } from './grade-approval';

export const dynamic = 'force-dynamic';

export default function ApprovalsPage() {
  return (
    <AccountShell title="Grade approvals">
      <p>
        Synthetic fixtures only. A mark reaches a student in four steps:{' '}
        <strong>Draft</strong> (marker) → <strong>Confirmed</strong> (instructor
        sign-off) → <strong>Approved</strong> (academic manager or course
        coordinator) → <strong>Published</strong>. This page is the
        approver&apos;s queue. It lists only confirmed drafts in offerings your
        current delegation covers, and the server refuses an approval from the
        student, the marker or the confirmer, compared person by person.
      </p>
      <p lang="ar" dir="rtl">
        بيانات اصطناعية فقط. تمر الدرجة بأربع مراحل: مسودة ثم تأكيد المدرّس ثم
        اعتماد مدير أكاديمي أو منسق مقرر ثم النشر. هذه الصفحة قائمة المعتمِد،
        ولا يقبل الخادم اعتماداً من الطالب أو المصحح أو المؤكِّد.
      </p>
      <p>
        Approval covers the exact version shown. Any later change to the score,
        feedback, attempt or confirmation withdraws it automatically, so what is
        published is always what was approved.
      </p>
      <GradeApprovalWorkflow />
    </AccountShell>
  );
}
