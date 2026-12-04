import { AccountShell } from '../account-shell';
import { DataExport } from './data-export';

export const dynamic = 'force-dynamic';

export default function MyDataPage() {
  return (
    <AccountShell title="Your personal data">
      <p>
        Synthetic fixtures only. You can download a copy of the personal data
        Aegis holds about you (GDPR right of access and data portability) as a
        machine-readable JSON file: your account, roles, enrollments,
        submissions, published results with feedback, privacy requests and the
        last 90 days of your own account activity.
      </p>
      <p>
        Because the file contains everything at once, it can only be downloaded
        within five minutes of signing in. If your sign-in is older, sign out
        and sign in again first. Every export is recorded in the audit trail.
      </p>
      <p>
        Unreleased grade drafts, other people and security secrets are never
        included. To ask for erasure or restriction, contact the privacy office:
        those requests are reviewed by an administrator because academic records
        have retention duties.
      </p>
      <p lang="ar" dir="rtl">
        يمكنك تنزيل نسخة من بياناتك الشخصية بصيغة JSON خلال خمس دقائق من تسجيل
        الدخول. يُسجَّل كل تنزيل في سجل التدقيق.
      </p>
      <DataExport />
      <p>
        <a href="/api/grades/transcript?format=pdf" download>
          Download your transcript (PDF)
        </a>
      </p>
    </AccountShell>
  );
}
