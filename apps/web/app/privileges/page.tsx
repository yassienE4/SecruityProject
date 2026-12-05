import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { PrivilegeWorkflow } from './privilege-workflow';

export const metadata: Metadata = { title: 'Privilege requests · Aegis LMS' };

export default function PrivilegesPage() {
  return (
    <AccountShell
      title="Privilege requests"
      intro={
        <>
          <p>
            Request a privileged role, or review someone else's request. A
            different eligible person must approve every request.
          </p>
          <Arabic>
            اطلب دورًا ذا صلاحيات أو راجع طلب شخص آخر. يجب أن يوافق على كل طلب
            شخصٌ آخر مؤهل.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            A second account belonging to the same person does not count as a
            second person. Nobody can approve their own request, and there is no
            way around this rule.
          </p>
          <p>
            Real use of these roles stays on hold until the university names the
            people responsible and decides who holds the keys.
          </p>
          <Arabic>
            الحساب الثاني للشخص نفسه لا يُعدّ شخصًا آخر، ولا يمكن لأحد الموافقة
            على طلبه. يبقى الاستخدام الحقيقي معلّقًا حتى تحدد الجامعة المسؤولين.
          </Arabic>
        </>
      }
    >
      <PrivilegeWorkflow />
    </AccountShell>
  );
}
