import { AccountShell } from '../account-shell';
import { PrivilegeWorkflow } from './privilege-workflow';

export default function PrivilegesPage() {
  return (
    <AccountShell title="Privilege requests and independent review">
      <p>
        Synthetic fixtures only. Approval requires a different eligible person,
        not just another account. Real independent operation remains held until
        named people, authority and custody arrangements are established. There
        is no solo fallback or browser bootstrap route.
      </p>
      <p lang="ar" dir="rtl">
        بيانات اصطناعية فقط. تتطلب الموافقة شخصاً آخر مخولاً، وليس مجرد حساب
        آخر. تظل العمليات الحقيقية معلقة حتى تعيين الأشخاص والصلاحيات وترتيبات
        الحفظ. لا يوجد استثناء للموافقة الفردية.
      </p>
      <PrivilegeWorkflow />
    </AccountShell>
  );
}
