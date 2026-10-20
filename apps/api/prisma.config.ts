import { defineConfig } from 'prisma/config';
import { readEnvironment } from './src/environment';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: readEnvironment().MIGRATION_DATABASE_URL },
});
