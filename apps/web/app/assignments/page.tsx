import { AccountShell } from '../account-shell';
import { AssignmentWorkflow } from './assignment-workflow';

export default function AssignmentsPage() {
  return (
    <AccountShell title="Assignments and individual extensions">
      <p>
        Synthetic fixtures only. Teachers set up, read and edit one assignment
        of one term-specific offering, and record a constrained deadline
        extension for one named student. The Nest API is the only authority:
        every change is checked against the exact offering, the live teaching
        duty and the exact grant, validated against a bounded schema, and
        written with a mandatory audit record in the same transaction.
      </p>
      <p lang="ar" dir="rtl">
        بيانات اصطناعية فقط. يضبط المدرّسون مهمة دراسية واحدة لعرض دراسي محدد
        ويقرؤونها ويعدّلونها، ويسجّلون تمديدًا محدودًا لموعد التسليم لطالب معيّن
        بالاسم. الخادم هو المرجع الوحيد للصلاحيات: يُفحص كل تغيير مقابل العرض
        ومهمة التدريس وصلاحية محددة، ويُتحقق من صحته وحدوده، ويُسجَّل تدقيق
        إلزامي في المعاملة نفسها.
      </p>
      <p>
        A deadline is stored as a UTC instant with an explicit IANA time zone
        for display, so it is never read as server-local time. A
        student-specific extension replaces only that student&apos;s effective
        deadline; it never moves the deadline of the whole offering. Students
        see only their own assignments and their own effective deadline.
      </p>
      <p>
        Before the first published result, the maximum score and the deadline
        may still be corrected. Once a result exists they are frozen: an
        ordinary edit cannot reinterpret a published mark, and only a later
        approved amendment flow may change it.
      </p>
      <AssignmentWorkflow />
    </AccountShell>
  );
}
