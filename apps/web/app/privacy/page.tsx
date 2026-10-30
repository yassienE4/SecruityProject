import { AccountShell } from '../account-shell';
import { PrivacyWorkflow } from './privacy-workflow';

export default function PrivacyPage() {
  return (
    <AccountShell title="Privacy requests and retention">
      <p>
        Synthetic fixtures only. A privacy duty holder records that a verified
        person asked for access, erasure or restriction, and a reviewer records
        which closed outcome applies. This workflow never deletes an account, a
        published grade revision, an amendment or an audit row: an approved
        erasure closes <em>access</em> and leaves the retained record in place.
      </p>
      <p lang="ar" dir="rtl">
        بيانات اصطناعية فقط. يسجّل مسؤول الخصوصية أن شخصاً تم التحقق من هويته
        طلب الوصول أو المحو أو تقييد المعالجة، ثم يسجّل المراجع النتيجة المغلقة
        المنطبقة. لا يحذف هذا المسار حساباً ولا نسخة علامة منشورة ولا تعديلاً
        ولا سجل تدقيق: الموافقة على المحو تُغلق <em>الوصول</em> وتُبقي السجل
        المحتفظ به في مكانه.
      </p>
      <p>
        Retention periods are named configuration with approved ceilings —
        access log 14 days, audit 90 days, evaluator profile 30 days after the
        recorded final discussion — and a period may be shortened but never
        lengthened by editing data. Retained history never authorises a read.
        Nothing on this page asserts legal compliance; a real deployment still
        needs an appointed operator and privacy contact, applicable legal review
        and reviewed notices in both languages.
      </p>
      <p lang="ar" dir="rtl">
        مدد الاحتفاظ إعدادات مُسمّاة بحدود عليا معتمدة: سجل الوصول ١٤ يوماً،
        والتدقيق ٩٠ يوماً، وملف المُقيِّم ٣٠ يوماً بعد المناقشة النهائية
        المسجّلة. يمكن تقصير المدة ولا يمكن إطالتها بتعديل البيانات. ولا يُجيز
        السجل المحتفظ به أي قراءة. لا يؤكد أي شيء في هذه الصفحة الامتثال
        القانوني؛ فالنشر الحقيقي يحتاج مسؤولاً وجهة اتصال للخصوصية، ومراجعة
        قانونية منطبقة، وإشعارات مراجَعة باللغتين.
      </p>
      <PrivacyWorkflow />
    </AccountShell>
  );
}
