import { AccountShell } from '../account-shell';
import { SecurityDashboard } from './security-dashboard';

export const dynamic = 'force-dynamic';

export default function SecurityPage() {
  return (
    <AccountShell title="Security dashboard">
      <p>
        Synthetic fixtures only. Aggregate security and health figures for the
        security officer and platform administrator: sign-in failures, active
        and suspended sessions, authorization denials, workflow queues and
        backup and audit-export status. Every figure is a count; no row names a
        person, an address or a record. Each view is recorded in the audit
        trail.
      </p>
      <SecurityDashboard />
    </AccountShell>
  );
}
