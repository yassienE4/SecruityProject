import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { VerifyTranscript } from './verify-transcript';

export const metadata: Metadata = { title: 'Verify a transcript · Aegis LMS' };

export default function VerifyPage() {
  return (
    <AccountShell
      title="Verify a transcript"
      intro={
        <>
          <p>
            Choose a transcript PDF issued by Aegis to check that it is the
            exact file the university signed. You do not need an account.
          </p>
          <Arabic>
            اختر ملف كشف درجات PDF صادرًا من Aegis للتأكد من أنه الملف نفسه الذي
            وقّعته الجامعة. لا تحتاج إلى حساب.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            The file stays in your browser. Your browser sends only its SHA-256
            fingerprint.
          </p>
          <p>
            A pass means nobody changed the file since it was issued. It does
            not tell you who is showing it to you. Changing even one character
            makes the check fail.
          </p>
          <p>
            To check offline, download the{' '}
            <a href="/api/transcripts/verification-keys">public signing keys</a>{' '}
            and verify the Ed25519 signature over the statement shown after a
            successful check.
          </p>
          <Arabic>
            يبقى الملف في متصفحك ولا يُرسل إلا بصمته. النجاح يعني أن الملف لم
            يتغير منذ إصداره، ولا يدل على هوية من يعرضه عليك.
          </Arabic>
        </>
      }
    >
      <VerifyTranscript />
    </AccountShell>
  );
}
