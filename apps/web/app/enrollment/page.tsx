import { AccountShell } from '../account-shell';
import { EnrollmentWorkflow } from './enrollment-workflow';

export default function EnrollmentPage() {
  return (
    <AccountShell title="Enrollment and teaching assignments">
      <p>
        Synthetic fixtures only. This page enrolls and withdraws students and
        assigns or revokes teaching duties on one term-specific offering. The
        Nest API is the only authority: every change is checked against the
        exact delegated scope and lifecycle state, validated, bounded and
        written with a mandatory audit record in the same transaction. Students
        can never enroll themselves and instructors can never change enrollment.
      </p>
      <p lang="ar" dir="rtl">
        بيانات اصطناعية فقط. تتيح هذه الصفحة تسجيل الطلبة وسحبهم وإسناد مهام
        التدريس أو إلغاءها في عرض دراسي محدد. الخادم هو المرجع الوحيد للصلاحيات:
        يُفحص كل تغيير ضمن النطاق المفوَّض بدقة وحسب حالة العرض، ويُسجَّل تدقيق
        إلزامي في المعاملة نفسها. لا يمكن للطالب تسجيل نفسه ولا للمدرّس تغيير
        التسجيل.
      </p>
      <p>
        Membership changes take effect on the next protected request, without
        signing in again. Withdrawal and revocation keep the historical record
        instead of deleting it.
      </p>
      <EnrollmentWorkflow />
    </AccountShell>
  );
}
