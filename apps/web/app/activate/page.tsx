import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { ActivationForm } from './activation-form';

export const metadata: Metadata = { title: 'Activate account · Aegis LMS' };

export default function ActivationPage() {
  return (
    <AccountShell title="Activate your account">
      <ActivationForm />
    </AccountShell>
  );
}
