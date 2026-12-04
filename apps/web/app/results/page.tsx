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
        A published mark can never be edited. It changes only when one eligible
        academic person proposes a correction naming this exact revision, the
        exact attempt, the exact score, the exact feedback and a reason, and a{' '}
        <strong>different</strong> eligible person approves it. An approved
        correction appends the next revision and keeps the frozen denominator;
        nothing about the correction can be rewritten afterwards, and every
        earlier revision stays readable to you. A teaching assistant holds
        neither action, and nobody may propose or approve a correction to their
        own record.
      </p>
      <p lang="ar" dir="rtl">
        لا يمكن تعديل الدرجة المنشورة أبداً. تتغير فقط عندما يقترح شخص أكاديمي
        مؤهل تصحيحاً يحدد هذا الإصدار بالذات والمحاولة والدرجة والملاحظات
        والسبب، ويوافق عليه <strong>شخص آخر</strong> مؤهل. التصحيح المعتمد يضيف
        الإصدار التالي ويحافظ على الحد الأقصى المجمّد؛ ولا يمكن إعادة كتابة أي
        جزء منه لاحقاً، ويبقى كل إصدار سابق مقروءاً لك. المساعد التعليمي لا يملك
        أي من الإجراءين، ولا يجوز لأي شخص اقتراح أو اعتماد تصحيح لسجله الخاص.
      </p>
      <p>
        Feedback is shown exactly as the reviewer wrote it, as plain text. It is
        never rendered as HTML.
      </p>
      <section aria-labelledby="transcript-title">
        <h2 id="transcript-title">Transcript</h2>
        <p>
          Download your unofficial transcript: the latest published revision of
          every result you can see here, and nothing else.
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
