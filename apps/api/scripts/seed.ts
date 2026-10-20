import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import { readEnvironment } from '../src/environment';
import { databaseTimeouts } from '../src/database-timeouts';

async function main() {
  const environment = readEnvironment();
  const database = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: environment.MIGRATION_DATABASE_URL,
      ...databaseTimeouts,
    }),
  });
  try {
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
      'Synthetic invited fixture ready; no real account or login credential created.',
    );
  } finally {
    await database.$disconnect();
  }
}

void main().catch(() => {
  console.error('Local synthetic seed failed.');
  process.exitCode = 1;
});
