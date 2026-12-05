import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { VerifyTranscript } from './verify-transcript';

export const metadata: Metadata = { title: 'Verify a transcript · Aegis LMS' };

export default function VerifyPage() {
  return (
    <AccountShell title="Verify a transcript">
      <p>
        Synthetic fixtures only. Choose a transcript PDF issued by Aegis to
        check that it is exactly the file the university signed. The file never
        leaves your browser: only its SHA-256 fingerprint is sent.
      </p>
      <p>
        A valid result means the file is unchanged since it was issued. It does
        not tell you who is showing it to you. Any edit to the file, even one
        character, makes the check fail.
      </p>
      <VerifyTranscript />
      <p>
        To check offline, download the{' '}
        <a href="/api/transcripts/verification-keys">public signing keys</a> and
        verify the Ed25519 signature over the statement shown after a successful
        check.
      </p>
    </AccountShell>
  );
}
