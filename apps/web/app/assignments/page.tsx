import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { AssignmentWorkflow } from './assignment-workflow';

export const metadata: Metadata = { title: 'Assignments · Aegis LMS' };

export default function AssignmentsPage() {
  return (
    <AccountShell
      title="Assignments"
      intro={
        <>
          <p>
            See your assignments and your deadline for each. Teaching staff
            create and edit assignments and give one student an extension.
          </p>
          <Arabic>
            اطّلع على مهامك وموعد تسليم كل منها. ينشئ المدرّسون المهام
            ويعدّلونها ويمنحون طالبًا واحدًا تمديدًا.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            Each deadline is shown in the time zone of its course. An extension
            changes the deadline for that one student only. Students see only
            their own assignments and deadlines.
          </p>
          <p>
            Staff can correct the maximum score and the deadline until the first
            result is published. After that both are fixed, and only an approved
            correction can change a published mark.
          </p>
          <p>
            The server checks your teaching duty for the course on every change
            and records each change in the audit log.
          </p>
          <Arabic>
            يظهر كل موعد بالمنطقة الزمنية للمقرر، والتمديد يغيّر موعد طالب واحد
            فقط. يمكن تصحيح الدرجة القصوى والموعد حتى نشر أول نتيجة، وبعدها
            يُثبَّتان.
          </Arabic>
        </>
      }
    >
      <AssignmentWorkflow />
    </AccountShell>
  );
}
