import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { PasskeyManager } from './passkey-manager';

export const metadata: Metadata = { title: 'Passkeys · Aegis LMS' };

export const dynamic = 'force-dynamic';

export default function PasskeysPage() {
  return (
    <AccountShell
      title="Passkeys"
      intro={
        <>
          <p>
            Use a passkey or a security key instead of the 6-digit code after
            your password. Windows Hello, Touch ID, a phone or a FIDO2 key all
            work.
          </p>
          <Arabic>
            استخدم مفتاح مرور أو مفتاح أمان بدلًا من الرمز المكوّن من ٦ أرقام
            بعد كلمة المرور.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            A passkey works only on this site, so a look-alike phishing site
            cannot use it. It also confirms it is you when your network changes.
          </p>
          <p>
            Your authenticator app and recovery codes keep working. Adding or
            removing a passkey needs a sign-in less than 5 minutes old. The
            audit log records every change. An account recovery removes all
            passkeys.
          </p>
        </>
      }
    >
      <PasskeyManager />
    </AccountShell>
  );
}
