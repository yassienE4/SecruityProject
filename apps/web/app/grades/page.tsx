import { AccountShell } from '../account-shell';
import { GradeWorkflow } from './grade-workflow';

export default function GradesPage() {
  return (
    <AccountShell title="Grade drafts and feedback">
      <p>
        Synthetic fixtures only. A teacher or teaching assistant writes a draft
        score in hundredths of the assignment&apos;s own maximum, plus
        plain-text feedback, bound to one exact clean submission attempt. Nest
        is the only authority: it re-checks the session, the exact grade grant,
        the live teaching duty and the absence of a conflict of interest, then
        reads the eligibility revision and the maximum score under the shared
        assignment lock and stores the draft with its audit record in the same
        transaction.
      </p>
      <p lang="ar" dir="rtl">
        بيانات اصطناعية فقط. يكتب المدرّس أو المساعد التعليمي مسودة درجة بالمئات
        من الحد الأقصى للمهمة، مع ملاحظات نصية بسيطة، مرتبطة بمحاولة تسليم نظيفة
        واحدة محددة. الخادم هو المرجع الوحيد: يتحقق من الجلسة والصلاحية ومهمة
        التدريس وغياب تضارب المصالح، ثم يقرأ إصدار الأهلية والحد الأقصى تحت قفل
        المهمة المشترك ويحفظ المسودة مع سجل التدقيق في المعاملة نفسها.
      </p>
      <p>
        A draft is not a result. Nothing here is published, no student route
        reads it, and a student never sees a draft: releasing a grade is a
        later, separate slice. A teaching assistant may draft but not sign off;
        only an instructor holds that reviewed action, and the sign-off is
        withdrawn the moment the mark, the feedback or the binding changes.
      </p>
      <p>
        If a new eligible attempt arrives, or the maximum score is corrected
        before publication, an existing draft becomes stale. A stale draft stays
        visible and is refused for sign-off until it is explicitly rechecked
        against the current revision and the current maximum; it is never
        silently rebound to a different attempt.
      </p>
      <p>
        Feedback is stored and shown as literal text. It is never rendered as
        HTML, so angle brackets and quotes typed by a marker can never become
        markup in someone else&apos;s browser.
      </p>
      <GradeWorkflow />
    </AccountShell>
  );
}
