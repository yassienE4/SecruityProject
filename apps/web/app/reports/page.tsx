import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { ReportsWorkflow } from './reports-workflow';

export const metadata: Metadata = { title: 'Reports · Aegis LMS' };

export const dynamic = 'force-dynamic';

export default function ReportsPage() {
  return (
    <AccountShell
      title="Reports"
      intro={
        <>
          <p>
            Read counts for a course cohort, read named results if you are
            allowed to, and export approved reports.
          </p>
          <Arabic>
            اقرأ أعداد مجموعة طلاب مقرر، واقرأ النتائج بالأسماء إن كان مسموحًا
            لك، وصدّر التقارير المعتمدة.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            Each report is a fixed view with its own permission. No report
            accepts a filter, a column list or a scope. Permission to read
            counts does not let you read named results, and permission to read
            named results does not let you export them.
          </p>
          <p>
            Aegis hides any group smaller than the disclosure threshold. A
            hidden value shows as blank, not as zero or a rounded number. Aegis
            also hides any total that would let you work out a hidden value.
            This threshold limits what you can see. It does not make the data
            anonymous, and several reports about the same group can still be
            combined.
          </p>
          <p>
            The server checks your permission when you create an export and
            again each time you download it. If someone removes your permission,
            your next download fails. The oversight log records who asked for
            which report, how many rows it had and when, but not the report
            itself.
          </p>
          <Arabic>
            لكل تقرير صلاحيته الخاصة، وصلاحية قراءة الأعداد لا تسمح بقراءة
            النتائج بالأسماء أو تصديرها. يُخفى أي رقم لمجموعة أصغر من حد
            الإفصاح، وهذا لا يجعل البيانات مجهولة الهوية. يتحقق الخادم من
            صلاحيتك عند إنشاء التصدير وعند كل تنزيل.
          </Arabic>
        </>
      }
    >
      <ReportsWorkflow />
    </AccountShell>
  );
}
