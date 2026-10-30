import { AccountShell } from '../account-shell';
import { ResultsWorkflow } from './results-workflow';

export default function ResultsPage() {
  return (
    <AccountShell title="Your published results">
      <p>
        Synthetic fixtures only. This page reads exactly one route,{' '}
        <code>GET /api/grades/results</code>, which returns only your own
        released results and their history. Nest is the only authority: it
        re-checks the session, the reviewed self-read action and a live
        enrollment in the same offering, then reads the append-only publication
        table. A draft, another student&apos;s result and a mark that has not
        been released are structurally absent rather than filtered out.
      </p>
      <p lang="ar" dir="rtl">
        بيانات اصطناعية فقط. تقرأ هذه الصفحة مساراً واحداً فقط،{' '}
        <code>GET /api/grades/results</code>، ولا يعيد إلا نتائجك المنشورة
        وسجلها. الخادم هو المرجع الوحيد: يتحقق من الجلسة وصلاحية القراءة الذاتية
        والتسجيل الحيّ في نفس المقرر، ثم يقرأ جدول النشر غير القابل للتعديل.
        المسودة ونتيجة طالب آخر والدرجة غير المنشورة غائبة بنيوياً لا مفلترة.
      </p>
      <p>
        A result appears only after a reviewer has signed off the draft and an
        instructor has released it, and only once your own effective deadline
        has passed with every relevant timely scan decided. The value you read
        is the immutable published revision, out of a denominator that was
        frozen at the first release. If your enrollment is withdrawn, the very
        next request returns nothing: keeping history is not the same as
        granting access.
      </p>
      <p>
        Feedback is shown exactly as the reviewer wrote it, as plain text. It is
        never rendered as HTML.
      </p>
      <ResultsWorkflow />
    </AccountShell>
  );
}
