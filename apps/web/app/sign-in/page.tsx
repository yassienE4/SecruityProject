import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { SignInForm } from './sign-in-form';

export const metadata: Metadata = { title: 'Sign in · Aegis LMS' };

export default function SignInPage() {
  return (
    <AccountShell title="Sign in">
      <SignInForm />
    </AccountShell>
  );
}
