import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { GradeApprovalWorkflow } from './grade-approval';

export const metadata: Metadata = { title: 'Grade approvals · Aegis LMS' };

export const dynamic = 'force-dynamic';

export default function ApprovalsPage() {
  return (
    <AccountShell
      title="Grade approvals"
      intro={
        <>
          <p>
            Approve marks that an instructor has signed off, so the instructor
            can publish them. This list shows only signed-off drafts in courses
            you oversee.
          </p>
          <Arabic>
            وافق على الدرجات التي اعتمدها المدرّس حتى يتمكن من نشرها. تعرض
            القائمة المسودات المعتمدة في المقررات التي تشرف عليها فقط.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            A mark goes through four steps. The marker writes a draft. The
            instructor signs it off. An academic manager or course coordinator
            approves it. The instructor publishes it.
          </p>
          <p>
            The server refuses your approval if you are the student, the marker
            or the instructor who signed it off. Your approval covers the exact
            revision you see. Any later change to the score, feedback, attempt
            or sign-off withdraws it.
          </p>
          <Arabic>
            تمر الدرجة بأربع خطوات: مسودة، ثم اعتماد المدرّس، ثم موافقة مدير
            أكاديمي أو منسق مقرر، ثم النشر. يرفض الخادم موافقتك إذا كنت الطالب
            أو المصحح أو المدرّس المعتمِد، وأي تغيير لاحق يسحب الموافقة.
          </Arabic>
        </>
      }
    >
      <GradeApprovalWorkflow />
    </AccountShell>
  );
}
