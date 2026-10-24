import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Pool } from 'pg';
import { bootstrapGovernance } from '../src/governance-bootstrap';
import { readEnvironment } from '../src/environment';
import { databaseTimeouts } from '../src/database-timeouts';

async function main() {
  const { values } = parseArgs({
    options: {
      manifest: { type: 'string' },
      signature: { type: 'string' },
      'trusted-public-key': { type: 'string' },
      'synthetic-only': { type: 'boolean' },
    },
  });
  if (
    !values.manifest ||
    !values.signature ||
    !values['trusted-public-key'] ||
    !values['synthetic-only']
  )
    throw new Error(
      'Usage: tsx scripts/bootstrap-governance.ts --manifest FILE --signature FILE --trusted-public-key FILE --synthetic-only',
    );
  const environment = readEnvironment();
  const database = new Pool({
    connectionString: environment.MIGRATION_DATABASE_URL,
    ...databaseTimeouts,
  });
  const connection = await database.connect();
  try {
    console.log(
      JSON.stringify(
        await bootstrapGovernance(
          connection,
          readFileSync(values.manifest),
          readFileSync(values.signature),
          readFileSync(values['trusted-public-key'], 'utf8'),
        ),
      ),
    );
  } finally {
    connection.release();
    await database.end();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Bootstrap failed');
  process.exitCode = 1;
});
