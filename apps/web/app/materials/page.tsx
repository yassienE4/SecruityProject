import { AccountShell } from '../account-shell';
import { MaterialsWorkflow } from './materials-workflow';

export default function MaterialsPage() {
  return (
    <AccountShell title="Teaching materials">
      <p>
        Synthetic fixtures only. This page lists the teaching materials you may
        currently read: published materials of offerings you are presently
        enrolled in or teaching. A material is only ever downloadable when it is
        published <em>and</em> its stored PDF is clean at the moment of the
        request. The Nest API is the only authority: it re-checks the grant, the
        live membership, the publication state and the scan verdict on every
        request, so a withdrawn enrollment or an ended teaching duty removes
        access on your next request rather than at your next sign-in.
      </p>
      <p lang="ar" dir="rtl">
        بيانات اصطناعية فقط. تعرض هذه الصفحة المواد التعليمية التي يحق لك
        قراءتها حاليًا: المواد المنشورة للعروض الدراسية المسجَّل بها أو التي
        تُدرِّسها الآن. لا يمكن تنزيل مادة إلا إذا كانت منشورة وكان ملف PDF
        المخزَّن سليمًا في لحظة الطلب. الخادم هو المرجع الوحيد: يعيد فحص
        الصلاحية والعضوية الحالية وحالة النشر ونتيجة الفحص في كل طلب، لذا فإن
        سحب التسجيل أو انتهاء المهمة التعليمية يلغي الوصول في الطلب التالي.
      </p>
      <p>
        Uploaded PDFs are quarantined and scanned by a real isolated ClamAV
        engine before anything can be published. Pending, rejected and errored
        files can never be published and can never be downloaded, even by
        identifier. A clean verdict is risk reduction, not a safety guarantee,
        and no upload is ever executed, converted or extracted.
      </p>
      <p lang="ar" dir="rtl">
        تُحجَز ملفات PDF المرفوعة وتُفحص بمحرك ClamAV حقيقي ومعزول قبل أن يصبح
        أي شيء قابلًا للنشر. الملفات المعلَّقة أو المرفوضة أو التي حدث لها خطأ
        لا يمكن نشرها ولا تنزيلها إطلاقًا، حتى بمعرفة المعرّف. نتيجة الفحص
        السليمة تقليل للمخاطر وليست ضمانًا للسلامة، ولا يُنفَّذ أي ملف مرفوع أو
        يُحوَّل أو يُستخرج محتواه.
      </p>
      <p>
        Retiring a material withdraws it from readers immediately but keeps the
        record, its file link and its audit history. There is no delete path.
      </p>
      <p lang="ar" dir="rtl">
        سحب المادة يخفيها عن القراء فورًا مع الاحتفاظ بالسجل ورابط الملف وسجل
        التدقيق. لا يوجد مسار للحذف.
      </p>
      <MaterialsWorkflow />
    </AccountShell>
  );
}
