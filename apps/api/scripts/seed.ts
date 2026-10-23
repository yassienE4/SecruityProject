import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import { readEnvironment } from '../src/environment';
import { databaseTimeouts } from '../src/database-timeouts';
import { randomBytes, createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

async function main() {
  const environment = readEnvironment();
  const database = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: environment.MIGRATION_DATABASE_URL,
      ...databaseTimeouts,
    }),
  });
  try {
    const credential = randomBytes(32).toString('hex');
    const credentialHash = createHash('sha256')
      .update(credential)
      .digest('hex');
    await database.$transaction(async (transaction) => {
      const operator = await transaction.person.upsert({
        where: { id: '10000000-0000-4000-8000-000000000002' },
        create: {
          id: '10000000-0000-4000-8000-000000000002',
          displayName: 'Synthetic Invitation Operator',
          account: {
            create: {
              emailCanonical: 'invitation-operator@example.invalid',
              status: 'ACTIVE',
            },
          },
        },
        update: {},
        include: { account: true },
      });
      await transaction.$executeRaw`INSERT INTO invitation_operator (user_id, credential_hash) VALUES (${operator.account[0]!.id}::uuid, ${credentialHash}) ON CONFLICT (user_id) DO UPDATE SET credential_hash = EXCLUDED.credential_hash, enabled = true`;
    });
    const directory = resolve(__dirname, '../../../.local');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(
      resolve(directory, 'operator-credential'),
      credential + '\n',
      { mode: 0o600 },
    );
    await database.person.upsert({
      where: { id: '10000000-0000-4000-8000-000000000001' },
      create: {
        id: '10000000-0000-4000-8000-000000000001',
        displayName: 'Synthetic Student',
        account: {
          create: {
            emailCanonical: 'student@example.invalid',
            status: 'INVITED',
          },
        },
      },
      update: {},
    });
    console.log(
      'Synthetic fixtures ready; narrow invitation capability saved owner-only in .local/operator-credential. No learning login created.',
    );
  } finally {
    await database.$disconnect();
  }
}

void main().catch(() => {
  console.error('Local synthetic seed failed.');
  process.exitCode = 1;
});
