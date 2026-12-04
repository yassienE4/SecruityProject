// Chooses the #32 capacity actors from a demo credential file (docs/demo-dataset.md).
//
//   node scripts/capacity-plan.mjs <demo-credentials.json> <actors.json>
//
// The output holds passwords and TOTP seeds, so it is created exclusively with
// mode 0600 and must stay under the git-ignored `.local/` directory.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const keep = ({ email, password, totpSeed, role }) => ({
  email,
  password,
  totpSeed,
  role,
});

function byRole(accounts, role, count) {
  const chosen = accounts
    .filter((account) => account.role === role)
    .sort((a, b) => a.email.localeCompare(b.email));
  if (chosen.length < count)
    throw new Error(`Need ${count} ${role} accounts, found ${chosen.length}.`);
  return chosen.slice(0, count).map(keep);
}

/** Readers and uploaders are disjoint students; authors are instructors. */
export function selectActors(credentials, { readers, authors, uploaders }) {
  if (credentials?.syntheticOnly !== true)
    throw new Error('Credential file is not marked synthetic-only.');
  if (credentials.status !== 'complete')
    throw new Error('Credential file is not complete.');
  if (
    !credentials.accounts.every((account) =>
      account.email.endsWith('@example.invalid'),
    )
  )
    throw new Error(
      'Every account must be an @example.invalid synthetic address.',
    );
  const students = byRole(credentials.accounts, 'student', readers + uploaders);
  return {
    readers: students.slice(0, readers),
    uploaders: students.slice(readers),
    authors: byRole(credentials.accounts, 'instructor', authors),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [source, target] = process.argv.slice(2);
  if (!source || !target) {
    console.error(
      'usage: capacity-plan.mjs <demo-credentials.json> <actors.json>',
    );
    process.exit(2);
  }
  if (!resolve(target).startsWith(resolve('.local') + '/')) {
    console.error('The actor file must be written under .local/.');
    process.exit(2);
  }
  const plan = selectActors(JSON.parse(readFileSync(source, 'utf8')), {
    // The demo has six instructors, the only role here allowed to author
    // announcements, so 44 student readers make up the 50 sessions.
    readers: 44,
    authors: 6,
    uploaders: 5,
  });
  writeFileSync(target, JSON.stringify(plan), { mode: 0o600, flag: 'wx' });
  console.log(
    `wrote ${plan.readers.length} readers, ${plan.authors.length} authors, ${plan.uploaders.length} uploaders`,
  );
}
