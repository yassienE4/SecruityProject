import { config } from 'dotenv';
import { resolve } from 'node:path';
import { z } from 'zod';

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
const localDatabaseUrl = z.url().refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    ['postgres:', 'postgresql:'].includes(url.protocol) &&
    loopbackHosts.has(url.hostname) &&
    ['55432', '55433'].includes(url.port) &&
    url.pathname === '/aegis_local' &&
    url.search === '' &&
    url.hash === ''
  );
}, 'Only the dedicated loopback aegis_local database is allowed');

export const environmentSchema = z
  .object({
    APP_MODE: z.literal('local'),
    NODE_ENV: z.enum(['development', 'test']),
    API_PORT: z.coerce.number().int().min(1024).max(65535),
    APP_ORIGIN: z.enum(['http://127.0.0.1:3000', 'http://localhost:3000']),
    DATABASE_URL: localDatabaseUrl,
    WORKER_DATABASE_URL: localDatabaseUrl,
    MIGRATION_DATABASE_URL: localDatabaseUrl,
    SESSION_SECRET: z.string().regex(/^[a-f0-9]{96}$/),
    TOTP_KEY: z.string().regex(/^[a-f0-9]{64}$/),
    MAIL_KEY: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .superRefine((environment, context) => {
    if (environment.NODE_ENV !== 'test') return;
    for (const key of [
      'DATABASE_URL',
      'WORKER_DATABASE_URL',
      'MIGRATION_DATABASE_URL',
    ] as const) {
      if (!URL.canParse(environment[key])) continue;
      const url = new URL(environment[key]);
      if (url.hostname !== '127.0.0.1' || url.port !== '55433') {
        context.addIssue({
          code: 'custom',
          path: [key],
          message: 'Tests require the disposable loopback database',
        });
      }
    }
  });

export type LocalEnvironment = z.infer<typeof environmentSchema>;

export function readEnvironment(): LocalEnvironment {
  config({ path: resolve(__dirname, '../../../.env'), quiet: true });
  const result = environmentSchema.safeParse(process.env);
  if (!result.success) {
    const keys = [
      ...new Set(result.error.issues.map((issue) => issue.path.join('.'))),
    ];
    throw new Error(
      `Invalid local configuration: ${keys.join(', ')}. Run local:setup; production mode is not implemented.`,
    );
  }
  return result.data;
}
