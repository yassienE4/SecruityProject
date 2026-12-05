import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { AnnouncementWorkflow } from './announcement-workflow';

export const metadata: Metadata = { title: 'Announcements · Aegis LMS' };

export default function AnnouncementsPage() {
  return (
    <AccountShell
      title="Announcements"
      intro={
        <>
          <p>
            Read announcements for the courses you take or teach. Staff write
            and publish them here. Announcements appear only on this site.
            Nobody emails them.
          </p>
          <Arabic>
            اقرأ إعلانات المقررات التي تدرسها أو تدرّسها. يكتبها الموظفون
            وينشرونها من هنا، وتظهر على هذا الموقع فقط ولا تُرسل بالبريد.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            The server checks your enrollment or teaching duty on every request.
            If you leave a course, you stop seeing its announcements on your
            next request.
          </p>
          <p>
            Announcements are plain text. If an author types angle brackets,
            quotes or code, you see those characters as typed. The page never
            runs them.
          </p>
          <Arabic>
            يتحقق الخادم من تسجيلك في كل طلب. الإعلانات نص عادي، وأي رموز أو
            شيفرة يكتبها المؤلف تظهر كما هي ولا تُنفَّذ.
          </Arabic>
        </>
      }
    >
      <AnnouncementWorkflow />
    </AccountShell>
  );
}
