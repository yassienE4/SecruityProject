import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { ActivationForm } from './activation-form';

export const metadata: Metadata = { title: 'Activate account · Aegis LMS' };

export default function ActivationPage() {
  return (
    <AccountShell
      title="Activate your account"
      intro={
        <>
          <p>
            Choose a password to activate the account you were invited to.
            Activating does not sign you in. You then sign in and set up an
            authenticator app.
          </p>
          <Arabic>
            اختر كلمة مرور لتفعيل الحساب الذي دُعيت إليه. التفعيل لا يسجّل
            دخولك، وبعده تسجّل الدخول وتضبط تطبيق المصادقة.
          </Arabic>
        </>
      }
    >
      <ActivationForm />
    </AccountShell>
  );
}
