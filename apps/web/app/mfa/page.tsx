import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { MfaForm } from './mfa-form';

export const metadata: Metadata = { title: 'Verify MFA · Aegis LMS' };

export default function MfaPage() {
  return (
    <AccountShell title="Verify your second factor">
      <MfaForm />
    </AccountShell>
  );
}
