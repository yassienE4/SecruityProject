import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { RecoveryWorkflow } from './recovery-workflow';

export const metadata: Metadata = { title: 'Account recovery · Aegis LMS' };

export default function RecoveryPage() {
  return (
    <AccountShell
      title="Account recovery"
      intro={
        <>
          <p>
            Help a person who lost their password or authenticator, and suspend
            or close accounts.
          </p>
          <Arabic>
            ساعد شخصًا فقد كلمة المرور أو جهاز المصادقة، وعلّق الحسابات أو
            أغلقها.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            Before you start a recovery, confirm who the person is through a
            contact channel that existed before they asked, such as their known
            university phone number. Do not ask for or upload identity
            documents.
          </p>
          <p>
            Recovery puts the account in a restricted state that expires.
            Recovering an account with extra privileges also needs approval from
            a second authorised person. Until that person approves, nothing
            about the account changes.
          </p>
          <Arabic>
            قبل بدء الاستعادة، تحقّق من هوية الشخص عبر قناة اتصال كانت موجودة
            قبل طلبه، ولا تطلب وثائق هوية. تدخل الاستعادة حالة مقيّدة مؤقتة،
            وتحتاج استعادة الحسابات ذات الصلاحيات إلى موافقة شخص آخر مخوّل.
          </Arabic>
        </>
      }
    >
      <RecoveryWorkflow />
    </AccountShell>
  );
}
