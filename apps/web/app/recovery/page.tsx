import { AccountShell } from '../account-shell';
import { RecoveryWorkflow } from './recovery-workflow';

export default function RecoveryPage() {
  return (
    <AccountShell title="Account recovery and account lifecycle">
      <p>
        Synthetic fixtures only. A support officer records that they recognised
        the person through a channel that already existed before the request —
        never an identity document or an uploaded case file. Ordinary recovery
        enters a restricted, expiring state. Privileged recovery additionally
        needs approval from a different, currently authorised person; without
        one the request stays held and nothing about the account changes.
      </p>
      <p lang="ar" dir="rtl">
        بيانات اصطناعية فقط. يسجّل موظف الدعم أنه تعرّف على الشخص عبر قناة قائمة
        مسبقاً — لا تُرفع وثائق هوية ولا ملفات حالة. تدخل الاستعادة العادية حالة
        مقيّدة مؤقتة. وتتطلب استعادة الحسابات ذات الصلاحيات موافقة شخص آخر مخوّل
        حالياً؛ وبدون ذلك يبقى الطلب معلّقاً ولا يتغير شيء في الحساب.
      </p>
      <RecoveryWorkflow />
    </AccountShell>
  );
}
