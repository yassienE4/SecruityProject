import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { PrivateFilesWorkflow } from './private-files-workflow';

export const metadata: Metadata = { title: 'Private files · Aegis LMS' };

export default function PrivateFilesPage() {
  return (
    <AccountShell
      title="Private files"
      intro={
        <>
          <p>
            Upload one PDF of up to 20 MiB for a course you are enrolled in, and
            check its scan result.
          </p>
          <Arabic>
            ارفع ملف PDF واحدًا بحجم أقصاه ٢٠ ميغابايت لمقرر مسجّل فيه، وتابع
            نتيجة فحصه.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            The server checks your session and enrollment, saves the file under
            a random private name and gives you a receipt once the whole upload
            is stored.
          </p>
          <p>
            A virus scanner checks every file. You can see whether your file is
            pending, clean, rejected or in error. Only a clean file can be
            downloaded, and only by people who may read it. A clean scan lowers
            the risk. It does not prove a file is safe.
          </p>
          <Arabic>
            يحفظ الخادم الملف باسم خاص عشوائي ويعطيك إيصالًا بعد اكتمال الرفع.
            يفحص برنامج مكافحة الفيروسات كل ملف، ولا يمكن تنزيل إلا الملف
            السليم.
          </Arabic>
        </>
      }
    >
      <PrivateFilesWorkflow />
    </AccountShell>
  );
}
