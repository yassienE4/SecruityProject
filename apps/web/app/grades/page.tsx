import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { GradeWorkflow } from './grade-workflow';

export const metadata: Metadata = { title: 'Grade drafts · Aegis LMS' };

export default function GradesPage() {
  return (
    <AccountShell
      title="Grade drafts"
      intro={
        <>
          <p>
            Mark a student's submitted attempt: enter a score out of the
            assignment's maximum and write feedback. A teaching assistant can
            write drafts. Only an instructor can sign a draft off.
          </p>
          <Arabic>
            قيّم محاولة التسليم الخاصة بالطالب: أدخل الدرجة من الحد الأقصى
            للمهمة واكتب ملاحظاتك. يستطيع المساعد التعليمي كتابة المسودات، ولا
            يعتمدها إلا المدرّس.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            A draft is not a result. Students never see drafts. A draft reaches
            a student only after an instructor signs it off, an approver
            approves it and an instructor publishes it.
          </p>
          <p>
            Each draft is tied to one clean submission attempt. If the student
            hands in a newer eligible attempt, or someone corrects the maximum
            score, the draft becomes stale. You must recheck a stale draft
            before anyone can sign it off. Changing the score, the feedback or
            the attempt withdraws an existing sign-off.
          </p>
          <p>
            The server checks your session, your teaching duty for the course
            and any conflict of interest on every save, and records each change
            in the audit log. Feedback is shown as plain text, never as HTML.
          </p>
          <p>
            Once a result is published, you cannot edit it here. A correction
            needs a reasoned request and approval from a different person. See
            Corrections.
          </p>
          <Arabic>
            المسودة ليست نتيجة ولا يراها الطالب. تصل الدرجة إلى الطالب فقط بعد
            اعتماد المدرّس وموافقة المعتمِد والنشر. بعد النشر لا يمكن تعديل
            النتيجة هنا، ويحتاج التصحيح إلى طلب مُعلَّل وموافقة شخص آخر.
          </Arabic>
        </>
      }
    >
      <GradeWorkflow />
    </AccountShell>
  );
}
