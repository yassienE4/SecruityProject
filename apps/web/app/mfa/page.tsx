import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { MfaForm } from './mfa-form';

export const metadata: Metadata = { title: 'Confirm it is you · Aegis LMS' };

export default function MfaPage() {
  return (
    <AccountShell
      title="Confirm it is you"
      intro={
        <>
          <p>
            Enter the 6-digit code from your authenticator app, use a recovery
            code or use a passkey.
          </p>
          <Arabic>
            أدخل الرمز المكوّن من ٦ أرقام من تطبيق المصادقة، أو استخدم رمز
            استرداد أو مفتاح مرور.
          </Arabic>
        </>
      }
    >
      <MfaForm />
    </AccountShell>
  );
}
