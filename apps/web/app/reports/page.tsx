import { AccountShell } from '../account-shell';
import { ReportsWorkflow } from './reports-workflow';

export const dynamic = 'force-dynamic';

export default function ReportsPage() {
  return (
    <AccountShell title="Scoped reports and oversight">
      <p>
        Synthetic fixtures only. A report here is an authorization surface, not
        a window onto a table. Each approved view is a named route backed by its
        own reviewed action, and there is no route that accepts a filter, a
        column list, a format or a scope. A caller who holds the counted
        oversight action is <strong>not</strong> thereby allowed to read named
        results, and an identifiable reader is <strong>not</strong> thereby
        allowed to export.
      </p>
      <p lang="ar" dir="rtl">
        بيانات اصطناعية فقط. التقرير هنا سطح تصريح، وليس نافذة على جدول. كل عرض
        معتمد مسار مسمّى يستند إلى إجراء مُراجع خاص به، ولا يوجد مسار يقبل
        مرشحاً أو قائمة أعمدة أو صيغة أو نطاقاً. من يملك إجراء المراقبة المحصورة{' '}
        <strong>لا</strong> يُسمح له تلقائياً بقراءة النتائج المسمّاة، ومن يقرأ
        النتائج المسمّاة <strong>لا</strong> يُسمح له تلقائياً بالتصدير.
      </p>
      <p>
        Every number on this page describes a group, and a group smaller than
        the disclosure threshold is withheld entirely — shown as nothing rather
        than rounded, so a hidden cell cannot be read as an empty cohort or as
        the threshold itself. A derived number whose inputs include a hidden one
        is withheld too, because otherwise <code>total &minus; shown</code>{' '}
        would hand back exactly what was hidden. This is a disclosure threshold,{' '}
        <strong>not</strong> anonymisation: an aggregate is not anonymous, and
        successive reports over the same cohort are not prevented from
        combining.
      </p>
      <p lang="ar" dir="rtl">
        كل رقم في هذه الصفحة يصف مجموعة، وأي مجموعة أصغر من حد الإفصاح تُحجب
        بالكامل — تُعرض كلا شيء لا كرقم مقرّب — حتى لا يُقرأ الخلية المحجوبة
        كمجموعة فارغة أو كالحد نفسه. وأي رقم مشتق يدخل في حسابه رقم محجوب يُحجب
        أيضاً، وإلا فإن <code>الإجمالي ناقص المعروض</code> يعيد بالضبط ما جُعل
        محجوباً. هذا حد إفصاح <strong>وليس</strong> إخفاء هوية: التجميع ليس
        مجهولاً، والتقارير المتتابعة على المجموعة نفسها لا تُمنع من التجاور.
      </p>
      <p>
        An export is authorized when it is generated and again when it is
        downloaded. Each download is a separate request that re-derives the
        export action against the same delivery, so revoking the authority
        closes the very next download while the record itself survives as
        history. The oversight record says who asked, which view, how many rows
        and when; it does not store the report body.
      </p>
      <p lang="ar" dir="rtl">
        يُصرَّح بالتصدير عند إنشائه ويُصرَّح به مرة أخرى عند تنزيله. كل تنزيل
        طلب مستقل يعيد اشتقاق إجراء التصدير على التسليم نفسه، فسحب الصلاحية يغلق
        التنزيل التالي مباشرة بينما يبقى السجل نفسه كتاريخ. سجل المراقبة يوضح من
        طلب وأي عرض وكم صفاً ومتى؛ ولا يخزّن متن التقرير.
      </p>
      <ReportsWorkflow />
    </AccountShell>
  );
}
