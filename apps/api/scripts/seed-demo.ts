import { readEnvironment } from '../src/environment';
import { seedDemo } from './demo-seed';

// Load the same ignored local environment as other commands, preserving an
// explicit caller's variables. Failures never print connection or credential data.
async function main() {
  try {
    readEnvironment();
    await seedDemo();
    console.log(
      'Synthetic Simpsons University demo ready. Credentials: .local/demo-credentials.json (owner-only).',
    );
  } catch {
    console.error(
      'Demo seed refused or failed. Check local mode, opt-in, empty database, scanner and exclusive credential file. Partial seeds are never overwritten.',
    );
    process.exitCode = 1;
  }
}
void main();
