import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { DataExport } from './data-export';

export const metadata: Metadata = { title: 'Your data · Aegis LMS' };

export const dynamic = 'force-dynamic';

export default function MyDataPage() {
  return (
    <AccountShell
      title="Your data"
      intro={
        <>
          <p>
            Download a copy of the personal data Aegis holds about you as a JSON
            file. It includes your account, roles, enrollments, submissions,
            published results with feedback, privacy requests and the last 90
            days of your account activity.
          </p>
          <Arabic>
            نزّل نسخة من بياناتك الشخصية لدى Aegis بصيغة JSON، وتشمل حسابك
            وأدوارك وتسجيلاتك وتسليماتك ونتائجك المنشورة وطلبات الخصوصية ونشاط
            آخر ٩٠ يومًا.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            The file holds everything at once, so you can download it only
            within 5 minutes of signing in. If you signed in earlier, sign out
            and sign in again. The audit log records every download.
          </p>
          <p>
            The file never includes unpublished grade drafts, other people's
            data or security secrets. To ask for erasure or restriction, contact
            the privacy office. An administrator reviews those requests, because
            the university must keep some academic records.
          </p>
          <Arabic>
            لا يمكن التنزيل إلا خلال ٥ دقائق من تسجيل الدخول، ويُسجَّل كل تنزيل.
            لطلب المحو أو التقييد تواصل مع مكتب الخصوصية.
          </Arabic>
        </>
      }
    >
      <DataExport />
    </AccountShell>
  );
}
