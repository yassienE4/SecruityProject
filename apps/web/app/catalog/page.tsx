import { AccountShell } from '../account-shell';
import { CatalogWorkflow } from './catalog-workflow';

export default function CatalogPage() {
  return (
    <AccountShell title="Organization, catalog and offering administration">
      <p>
        Synthetic fixtures only. This page edits the academic organization
        hierarchy, terms, catalog courses and term-specific offerings. The Nest
        API is the only authority: every change is checked against the exact
        delegated scope, validated, bounded and written with a mandatory audit
        record in the same transaction. Archived offerings are read-only.
      </p>
      <p lang="ar" dir="rtl">
        بيانات اصطناعية فقط. تتيح هذه الصفحة إدارة التسلسل التنظيمي الأكاديمي
        والفصول الدراسية والمقررات والعروض الخاصة بكل فصل. الخادم هو المرجع
        الوحيد للصلاحيات: يُفحص كل تغيير ضمن النطاق المفوَّض بدقة، ويُسجَّل
        تدقيق إلزامي في المعاملة نفسها. العروض المؤرشفة للقراءة فقط.
      </p>
      <p>
        Times are stored as UTC instants and rendered here in the term&apos;s
        declared IANA time zone, not the browser default.
      </p>
      <CatalogWorkflow />
    </AccountShell>
  );
}
