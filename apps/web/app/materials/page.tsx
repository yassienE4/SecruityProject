import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { MaterialsWorkflow } from './materials-workflow';

export const metadata: Metadata = { title: 'Materials · Aegis LMS' };

export default function MaterialsPage() {
  return (
    <AccountShell
      title="Materials"
      intro={
        <>
          <p>
            Download the course PDFs for the courses you take or teach. Staff
            upload, publish and retire materials here.
          </p>
          <Arabic>
            نزّل ملفات PDF الخاصة بالمقررات التي تدرسها أو تدرّسها. يرفع
            الموظفون المواد وينشرونها ويسحبونها من هنا.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            A virus scanner checks every uploaded PDF before staff can publish
            it. You can download a material only while it is published and its
            last scan was clean. A clean scan lowers the risk. It does not prove
            a file is safe.
          </p>
          <p>
            The server checks your enrollment or teaching duty on every request.
            If you leave a course, your access ends on your next request, not at
            your next sign-in.
          </p>
          <p>
            Retiring a material hides it from readers at once. The record and
            its audit history stay. Nobody can delete a material.
          </p>
          <Arabic>
            يفحص برنامج مكافحة الفيروسات كل ملف PDF قبل نشره، ولا يمكن تنزيل
            المادة إلا إذا كانت منشورة وسليمة. يتحقق الخادم من تسجيلك في كل طلب،
            وسحب المادة يخفيها فورًا مع الاحتفاظ بسجلها.
          </Arabic>
        </>
      }
    >
      <MaterialsWorkflow />
    </AccountShell>
  );
}
