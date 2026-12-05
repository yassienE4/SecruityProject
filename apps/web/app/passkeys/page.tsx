import { AccountShell } from '../account-shell';
import { PasskeyManager } from './passkey-manager';

export const dynamic = 'force-dynamic';

export default function PasskeysPage() {
  return (
    <AccountShell title="Passkeys and security keys">
      <p>
        Synthetic fixtures only. A passkey (Windows Hello, Touch ID, a phone, or
        a FIDO2 security key) can replace the six-digit authenticator code after
        your password, and confirms it is you when your network changes. It is
        bound to this site, so a look-alike phishing page cannot use it.
      </p>
      <p>
        Your authenticator app and recovery codes keep working. Adding or
        removing a passkey needs a sign-in under five minutes old, and every
        change is recorded in the audit trail. An account recovery removes all
        passkeys.
      </p>
      <PasskeyManager />
    </AccountShell>
  );
}
