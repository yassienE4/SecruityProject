import type { Metadata } from 'next';
import { AccountShell } from '../../account-shell';
import { RecoveryCompleteForm } from './complete-form';

export const metadata: Metadata = { title: 'Finish recovery · Aegis LMS' };

export default function RecoveryCompletePage() {
  return (
    <AccountShell title="Finish account recovery">
      <RecoveryCompleteForm />
    </AccountShell>
  );
}
