import type { Metadata } from 'next';
import { AccountShell } from '../../account-shell';
import { RecoveryCompleteForm } from './complete-form';

export const metadata: Metadata = { title: 'Complete recovery · Aegis LMS' };

export default function RecoveryCompletePage() {
  return (
    <AccountShell title="Complete account recovery">
      <RecoveryCompleteForm />
    </AccountShell>
  );
}
