import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { SignInForm } from './sign-in-form';

export const metadata: Metadata = { title: 'Sign in · Aegis LMS' };

export default function SignInPage() {
  return (
    <AccountShell
      title="Sign in"
      intro={
        <>
          <p>
            Sign in with the email address and password for your Aegis account.
            Next, you confirm it is you with your authenticator app or a
            passkey.
          </p>
          <Arabic>
            سجّل الدخول بعنوان البريد الإلكتروني وكلمة المرور لحسابك، ثم أكّد
            هويتك بتطبيق المصادقة أو مفتاح المرور.
          </Arabic>
        </>
      }
    >
      <SignInForm />
    </AccountShell>
  );
}
