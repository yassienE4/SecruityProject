import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { InvitationForm } from './invitation-form';

export const metadata: Metadata = { title: 'Managed invitations · Aegis LMS' };

export default function InvitationsPage() {
  return (
    <AccountShell title="Managed invitations">
      <InvitationForm />
    </AccountShell>
  );
}
