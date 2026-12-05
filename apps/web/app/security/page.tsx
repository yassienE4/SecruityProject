import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { SecurityDashboard } from './security-dashboard';

export const metadata: Metadata = { title: 'Security dashboard · Aegis LMS' };

export const dynamic = 'force-dynamic';

export default function SecurityPage() {
  return (
    <AccountShell
      title="Security dashboard"
      intro={
        <>
          <p>
            Counts of sign-in failures, sessions, refused requests, alerts, work
            queues, backups and audit exports, for the security officer and the
            platform administrator.
          </p>
          <Arabic>
            أعداد حالات فشل تسجيل الدخول والجلسات والطلبات المرفوضة والتنبيهات
            وقوائم العمل والنسخ الاحتياطية، لمسؤول الأمن ومدير المنصة.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            Every figure is a count. No figure names a person or an address.
            Detection alerts show the rule that fired and an internal ID. The
            audit log records each time someone opens this dashboard.
          </p>
          <p>
            Alerts come from rules that run every minute over the audit log,
            such as a burst of failed sign-ins or one account refused many
            times. Acknowledging an alert is final and recorded.
          </p>
        </>
      }
    >
      <SecurityDashboard />
    </AccountShell>
  );
}
