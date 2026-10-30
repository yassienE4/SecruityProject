import { AccountShell } from '../account-shell';
import { PrivateFilesWorkflow } from './private-files-workflow';

export default function PrivateFilesPage() {
  return (
    <AccountShell title="Private PDF submission and scanning">
      <p>
        Synthetic fixtures only. Upload one PDF of at most 20&nbsp;MiB for an
        offering you are currently enrolled in. The backend is the only
        authority: it re-checks your current session, grant and enrolment,
        stores the bytes under a random exclusive private name and records a
        receipt only after the complete bounded upload is durable.
      </p>
      <p lang="ar" dir="rtl">
        بيانات اصطناعية فقط. حمّل ملف PDF واحدًا لا يزيد عن ٢٠ ميغابايت لعرض
        دراسي مسجّل فيه حاليًا. الخادم هو المرجع الوحيد: يعيد التحقق من الجلسة
        والصلاحية والتسجيل، ويخزّن الملف باسم خاص عشوائي حصري، ولا يسجّل الإيصال
        إلا بعد اكتمال التحميل المحدود وثباته.
      </p>
      <p>
        Uploaded bytes are quarantined and scanned by a real isolated ClamAV
        engine. Pending, clean, rejected and error states are visible to the
        uploader. A clean verdict is risk reduction, not a safety guarantee, and
        nothing is injected, converted or executed. Downloads exist only for a
        clean file you may currently read.
      </p>
      <PrivateFilesWorkflow />
    </AccountShell>
  );
}
