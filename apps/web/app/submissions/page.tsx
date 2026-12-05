import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { SubmissionWorkflow } from './submission-workflow';

export const metadata: Metadata = { title: 'Submissions · Aegis LMS' };

export default function SubmissionsPage() {
  return (
    <AccountShell
      title="Submissions"
      intro={
        <>
          <p>
            Upload a PDF for an assignment and see every attempt you made with
            its scan result. Aegis marks your latest clean attempt that arrived
            on time.
          </p>
          <Arabic>
            ارفع ملف PDF لمهمة واطّلع على كل محاولاتك ونتيجة فحص كل منها. يعتمد
            Aegis أحدث محاولة سليمة وصلت في موعدها.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            An attempt is on time if the server received the whole upload before
            your deadline, or before your extension if you have one. Your
            computer's clock and the time you started uploading do not count.
          </p>
          <p>
            A virus scanner checks each attempt. An on-time attempt can finish
            scanning after the deadline. A later attempt that is pending or
            rejected never replaces an earlier clean one, and a rejected file
            does not give you extra time.
          </p>
          <p>
            Staff cannot publish results for an assignment while an on-time
            attempt is still being scanned. Nobody can download a file that is
            pending, rejected or in error, including you and your teachers.
          </p>
          <Arabic>
            تُعدّ المحاولة في موعدها إذا استلم الخادم الملف كاملًا قبل موعدك.
            المحاولة اللاحقة المعلّقة أو المرفوضة لا تحل محل محاولة سليمة سابقة،
            ولا يمكن لأحد تنزيل ملف غير سليم.
          </Arabic>
        </>
      }
    >
      <SubmissionWorkflow />
    </AccountShell>
  );
}
