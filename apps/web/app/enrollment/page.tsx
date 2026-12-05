import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { EnrollmentWorkflow } from './enrollment-workflow';

export const metadata: Metadata = { title: 'Enrollment · Aegis LMS' };

export default function EnrollmentPage() {
  return (
    <AccountShell
      title="Enrollment"
      intro={
        <>
          <p>
            Enroll students in a course offering, withdraw them, and assign or
            remove teaching staff.
          </p>
          <Arabic>
            سجّل الطلاب في عرض مقرر أو اسحبهم، وأسند مهام التدريس أو ألغها.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            Students cannot enroll themselves, and instructors cannot change
            enrollment. The server checks your delegated scope on every change
            and records each change in the audit log.
          </p>
          <p>
            A change applies on the person's next request. They do not need to
            sign in again. Withdrawing a student or removing a teacher keeps the
            history.
          </p>
          <Arabic>
            لا يستطيع الطالب تسجيل نفسه ولا المدرّس تغيير التسجيل. يسري التغيير
            في الطلب التالي للشخص، ويبقى السجل التاريخي محفوظًا.
          </Arabic>
        </>
      }
    >
      <EnrollmentWorkflow />
    </AccountShell>
  );
}
