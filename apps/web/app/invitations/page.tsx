import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { InvitationForm } from './invitation-form';

export const metadata: Metadata = { title: 'Invitations · Aegis LMS' };

export default function InvitationsPage() {
  return (
    <AccountShell
      title="Invitations"
      intro={
        <>
          <p>
            Invite a person to create an Aegis account. Only the local operator
            can send invitations, and there is no public sign-up.
          </p>
          <Arabic>
            ادعُ شخصًا لإنشاء حساب في Aegis. لا يرسل الدعوات إلا المشغّل المحلي،
            ولا يوجد تسجيل عام.
          </Arabic>
        </>
      }
    >
      <InvitationForm />
    </AccountShell>
  );
}
