import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { PrivacyWorkflow } from './privacy-workflow';

export const metadata: Metadata = { title: 'Privacy requests · Aegis LMS' };

export default function PrivacyPage() {
  return (
    <AccountShell
      title="Privacy requests"
      intro={
        <>
          <p>
            Record a request from a verified person for access to, erasure of or
            restriction of their data. A reviewer then records the outcome. This
            page also shows how long each kind of record is kept.
          </p>
          <Arabic>
            سجّل طلب شخص تم التحقق منه للوصول إلى بياناته أو محوها أو تقييدها،
            ثم يسجّل المراجع النتيجة. تعرض الصفحة أيضًا مدة الاحتفاظ بكل نوع من
            السجلات.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            This page never deletes an account, a published grade, a correction
            or an audit entry. An approved erasure closes the person's access,
            removes their free-text feedback and correction reasons by
            destroying their encryption key, and keeps the academic record.
          </p>
          <p>
            Each retention period has an approved upper limit. You can shorten a
            period but not lengthen it. A kept record never gives anyone access
            to it.
          </p>
          <p>
            This page does not claim legal compliance. A real deployment still
            needs a named operator and privacy contact, a legal review and
            reviewed notices in English and Arabic.
          </p>
          <Arabic>
            لا تحذف هذه الصفحة حسابًا أو درجة منشورة أو تصحيحًا أو سجل تدقيق.
            المحو المعتمد يغلق الوصول ويتلف مفتاح تشفير الملاحظات النصية ويبقي
            السجل الأكاديمي. يمكن تقصير مدة الاحتفاظ ولا يمكن إطالتها، ولا تدّعي
            هذه الصفحة الامتثال القانوني.
          </Arabic>
        </>
      }
    >
      <PrivacyWorkflow />
    </AccountShell>
  );
}
