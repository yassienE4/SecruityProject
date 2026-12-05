import { config } from 'dotenv';
import { resolve } from 'node:path';
import { z } from 'zod';
import {
  assertEncryptedDataRoot,
  StorageGuardError,
  type StorageGuardMode,
} from './encrypted-storage';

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

const localEnvironmentObject = z.object({
  APP_MODE: z.literal('local'),
  NODE_ENV: z.enum(['development', 'test']),
  API_PORT: z.coerce.number().int().min(1024).max(65535),
  APP_ORIGIN: z.enum(['http://127.0.0.1:3000', 'http://localhost:3000']),
  /**
   * The only peers allowed to assert a client address. Empty by default, so
   * a direct connection to the API can never smuggle a forwarded header. The
   * local edge sets exactly one literal address here.
   */
  TRUSTED_PROXY_ADDRESSES: z
    .string()
    .regex(
      /^\s*((\d{1,3}\.){3}\d{1,3}|[0-9a-fA-F:]+)(\s*,\s*((\d{1,3}\.){3}\d{1,3}|[0-9a-fA-F:]+))*\s*$/,
    )
    .optional(),
  /**
   * Shared secret proving a request really came through the local edge. On
   * this machine the edge and any local process share `127.0.0.1`, so the
   * address alone cannot distinguish them. Absent means "trust no attestation
   * at all", never "trust everyone".
   */
  AEGIS_EDGE_TOKEN: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  DATABASE_URL: localDatabaseUrl,
  WORKER_DATABASE_URL: localDatabaseUrl,
  MIGRATION_DATABASE_URL: localDatabaseUrl,
  SESSION_SECRET: z.string().regex(/^[a-f0-9]{96}$/),
  TOTP_KEY: z.string().regex(/^[a-f0-9]{64}$/),
  MAIL_KEY: z.string().regex(/^[a-f0-9]{64}$/),
  RECORD_KEY: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  SIGNING_KEY: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  AEGIS_STORAGE_GUARD: z
    .enum(['verify', 'local-plaintext-exception'])
    .optional(),
  AEGIS_DATA_ROOT: z.string().startsWith('/').optional(),
  AEGIS_KEYRING_FILE: z.string().startsWith('/').optional(),
  AEGIS_PRIVATE_FILES_DIR: z.string().startsWith('/').optional(),
  AEGIS_CLAMD_HOST: z.enum(['127.0.0.1', 'localhost']).optional(),
  // SRS M10-03: optional local Loki push endpoint for the SIEM forwarder.
  AEGIS_LOKI_PUSH_URL: z
    .string()
    .regex(/^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}\/loki\/api\/v1\/push$/)
    .optional(),
  AEGIS_CLAMD_PORT: z.coerce.number().int().min(1024).max(65535).optional(),
  AEGIS_CLAMD_MAX_SIGNATURE_AGE_HOURS: z.coerce
    .number()
    .int()
    .min(1)
    .max(168)
    .optional(),
  AEGIS_DISPOSABLE_TEST_DATABASE: z.literal('1').optional(),
});

/** Every rule that holds whichever database identities a process is given. */
function refineLocalEnvironment(
  environment: Omit<
    z.infer<typeof localEnvironmentObject>,
    'WORKER_DATABASE_URL' | 'MIGRATION_DATABASE_URL'
  > & { WORKER_DATABASE_URL?: string; MIGRATION_DATABASE_URL?: string },
  context: z.RefinementCtx,
) {
  if (
    environment.AEGIS_STORAGE_GUARD === 'verify' &&
    !environment.AEGIS_DATA_ROOT
  ) {
    context.addIssue({
      code: 'custom',
      path: ['AEGIS_DATA_ROOT'],
      message: 'Verifying the encrypted data mount requires an absolute path',
    });
  }
  // Private files follow the same guard as PostgreSQL. Every plaintext path —
  // the explicit label and the disposable test marker alike — must name the
  // directory, so no code path can default to a directory inside the
  // repository.
  if (
    effectiveStorageGuardMode({
      AEGIS_STORAGE_GUARD: environment.AEGIS_STORAGE_GUARD,
      AEGIS_DISPOSABLE_TEST_DATABASE:
        environment.AEGIS_DISPOSABLE_TEST_DATABASE,
      NODE_ENV: environment.NODE_ENV,
    }) === 'local-plaintext-exception'
  ) {
    if (!environment.AEGIS_PRIVATE_FILES_DIR) {
      context.addIssue({
        code: 'custom',
        path: ['AEGIS_PRIVATE_FILES_DIR'],
        message:
          'The labelled plaintext exception requires an explicit private-file directory',
      });
    }
    if (
      environment.AEGIS_PRIVATE_FILES_DIR &&
      !environment.AEGIS_PRIVATE_FILES_DIR.startsWith('/tmp/') &&
      !environment.AEGIS_PRIVATE_FILES_DIR.startsWith('/private/')
    ) {
      context.addIssue({
        code: 'custom',
        path: ['AEGIS_PRIVATE_FILES_DIR'],
        message:
          'The plaintext exception may only use an ephemeral temporary directory',
      });
    }
  }
  if (
    environment.AEGIS_CLAMD_HOST !== undefined &&
    environment.NODE_ENV !== 'test' &&
    environment.AEGIS_CLAMD_HOST !== '127.0.0.1'
  ) {
    context.addIssue({
      code: 'custom',
      path: ['AEGIS_CLAMD_HOST'],
      message: 'The scanner must stay on loopback in local synthetic mode',
    });
  }
  if (
    environment.AEGIS_CLAMD_HOST !== undefined &&
    environment.AEGIS_CLAMD_PORT === undefined
  ) {
    context.addIssue({
      code: 'custom',
      path: ['AEGIS_CLAMD_PORT'],
      message: 'A scanner host requires its loopback port',
    });
  }
  if (
    environment.AEGIS_STORAGE_GUARD === 'local-plaintext-exception' &&
    environment.APP_MODE !== 'local'
  ) {
    context.addIssue({
      code: 'custom',
      path: ['AEGIS_STORAGE_GUARD'],
      message: 'The plaintext exception is limited to local synthetic mode',
    });
  }
  if (
    environment.AEGIS_DISPOSABLE_TEST_DATABASE !== undefined &&
    (environment.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
      environment.NODE_ENV !== 'test')
  ) {
    context.addIssue({
      code: 'custom',
      path: ['AEGIS_DISPOSABLE_TEST_DATABASE'],
      message: 'Disposable marker requires test mode and the value 1',
    });
  }
  if (environment.NODE_ENV !== 'test') return;
  for (const key of [
    'DATABASE_URL',
    'WORKER_DATABASE_URL',
    'MIGRATION_DATABASE_URL',
  ] as const) {
    const value = environment[key];
    if (!value || !URL.canParse(value)) continue;
    const url = new URL(value);
    if (url.hostname !== '127.0.0.1' || url.port !== '55433') {
      context.addIssue({
        code: 'custom',
        path: [key],
        message: 'Tests require the disposable loopback database',
      });
    }
  }
}

/** Operator commands and the worker, which connect as more than one identity. */
export const environmentSchema = localEnvironmentObject.superRefine(
  refineLocalEnvironment,
);

/** Database identities the API process must never hold (F22). */
export const foreignCredentials = [
  'WORKER_DATABASE_URL',
  'MIGRATION_DATABASE_URL',
] as const;
const withoutForeignCredentials = {
  WORKER_DATABASE_URL: true,
  MIGRATION_DATABASE_URL: true,
} as const;

const apiEnvironmentSchema = localEnvironmentObject
  .omit(withoutForeignCredentials)
  .superRefine(refineLocalEnvironment);

/**
 * The publicly reachable demo environment: synthetic data only, behind the edge,
 * inside the release Compose network. It is a second closed contract, not a
 * relaxation of the local one, so neither mode can drift into the other. Each
 * container receives only the database identities it needs; an omitted URL
 * becomes an identity PostgreSQL does not know. Secrets come from the keyring.
 */
const notGranted = 'postgresql://not-granted@postgres:5432/aegis_local';
const releaseDatabaseUrl = z
  .url()
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return (
      ['postgres:', 'postgresql:'].includes(url.protocol) &&
      url.hostname === 'postgres' &&
      url.port === '5432' &&
      url.pathname === '/aegis_local' &&
      url.search === '' &&
      url.hash === ''
    );
  }, 'Only the release Compose database is allowed')
  .default(notGranted);

export const releaseEnvironmentSchema = z.object({
  APP_MODE: z.literal('synthetic-release'),
  NODE_ENV: z.literal('production'),
  API_PORT: z.coerce.number().int().min(1024).max(65535),
  APP_ORIGIN: z
    .string()
    .regex(/^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9-]+)+$/),
  TRUSTED_PROXY_ADDRESSES: z.ipv4(),
  AEGIS_EDGE_TOKEN: z.string().regex(/^[a-f0-9]{64}$/),
  DATABASE_URL: releaseDatabaseUrl,
  WORKER_DATABASE_URL: releaseDatabaseUrl,
  MIGRATION_DATABASE_URL: releaseDatabaseUrl,
  AEGIS_STORAGE_GUARD: z.literal('verify').default('verify'),
  AEGIS_DATA_ROOT: z.string().startsWith('/'),
  AEGIS_KEYRING_FILE: z.string().startsWith('/'),
  AEGIS_PRIVATE_FILES_DIR: z.undefined().optional(),
  AEGIS_CLAMD_HOST: z.literal('clamav').optional(),
  // SRS M10-03: the release's internal Loki only.
  AEGIS_LOKI_PUSH_URL: z
    .literal('http://loki:3100/loki/api/v1/push')
    .optional(),
  AEGIS_CLAMD_PORT: z.coerce.number().int().min(1024).max(65535).optional(),
  AEGIS_CLAMD_MAX_SIGNATURE_AGE_HOURS: z.coerce
    .number()
    .int()
    .min(1)
    .max(168)
    .optional(),
  AEGIS_DISPOSABLE_TEST_DATABASE: z.undefined().optional(),
});

export type LocalEnvironment =
  z.infer<typeof environmentSchema> | z.infer<typeof releaseEnvironmentSchema>;

const apiReleaseEnvironmentSchema = releaseEnvironmentSchema.omit(
  withoutForeignCredentials,
);

/** What the API process may know: its own database identity and no other. */
export type ApiEnvironment = Omit<
  | z.infer<typeof apiEnvironmentSchema>
  | z.infer<typeof apiReleaseEnvironmentSchema>,
  (typeof foreignCredentials)[number]
>;

/**
 * Commands that create synthetic actors or sign synthetic authority. A release
 * additionally needs the explicit opt-in on the one command being run.
 */
export function syntheticCommandAllowed(
  environment: Record<string, string | undefined> = process.env,
) {
  if (environment.APP_MODE === 'local')
    return ['development', 'test'].includes(environment.NODE_ENV ?? '');
  return (
    environment.APP_MODE === 'synthetic-release' &&
    environment.NODE_ENV === 'production' &&
    environment.AEGIS_SYNTHETIC_DEMO === '1'
  );
}

/**
 * The guarded default is `verify`: a Linux host must prove that the configured
 * data root is the intended LUKS2 mount. Only local synthetic development and
 * the disposable test fixture may opt into the clearly labelled plaintext
 * exception, and they must do so explicitly rather than by omission.
 */
export function effectiveStorageGuardMode(environment: {
  AEGIS_STORAGE_GUARD?: string;
  AEGIS_DISPOSABLE_TEST_DATABASE?: string;
  NODE_ENV?: string;
}): StorageGuardMode {
  if (
    environment.AEGIS_STORAGE_GUARD === 'local-plaintext-exception' ||
    (environment.NODE_ENV === 'test' &&
      environment.AEGIS_DISPOSABLE_TEST_DATABASE === '1')
  )
    return 'local-plaintext-exception';
  return 'verify';
}

export function storageGuardOptions(environment: ApiEnvironment) {
  return {
    mode: effectiveStorageGuardMode(environment),
    dataRoot: environment.AEGIS_DATA_ROOT,
  };
}

/**
 * Startup gate shared by the API and the worker: both must be able to prove the
 * encrypted data mount before they accept work.
 */
export function assertStartupStorage(
  environment: ApiEnvironment = readApiEnvironment(),
) {
  if (effectiveStorageGuardMode(environment) === 'local-plaintext-exception')
    return { mode: 'local-plaintext-exception' as const };
  if (!environment.AEGIS_DATA_ROOT)
    throw new StorageGuardError('data-root-not-configured');
  const assessment = assertEncryptedDataRoot({
    mode: 'verify',
    dataRoot: environment.AEGIS_DATA_ROOT,
  });
  if (!('device' in assessment))
    throw new StorageGuardError('data-root-not-configured');
  return {
    mode: 'verify' as const,
    filesystem: assessment.filesystem,
  };
}

function parsed<Output>(result: z.ZodSafeParseResult<Output>): Output {
  if (!result.success) {
    const keys = [
      ...new Set(result.error.issues.map((issue) => issue.path.join('.'))),
    ];
    throw new Error(
      `Invalid configuration: ${keys.join(', ')}. Run local:setup for local mode; only the synthetic release mode may be deployed.`,
    );
  }
  return result.data;
}

const environmentFile = resolve(__dirname, '../../../.env');

/** The worker and operator commands. The API reads `readApiEnvironment`. */
export function readEnvironment(): LocalEnvironment {
  config({ path: environmentFile, quiet: true });
  return process.env.APP_MODE === 'synthetic-release'
    ? parsed(releaseEnvironmentSchema.safeParse(process.env))
    : parsed(environmentSchema.safeParse(process.env));
}

/**
 * The API process's own configuration. The shared local `.env` also names the
 * worker's and the schema owner's credentials; they are neither returned nor
 * loaded into this process's environment.
 */
export function readApiEnvironment(): ApiEnvironment {
  const file: Record<string, string> = {};
  config({ path: environmentFile, quiet: true, processEnv: file });
  for (const [key, value] of Object.entries(file))
    if (!(foreignCredentials as readonly string[]).includes(key))
      process.env[key] ??= value;
  return process.env.APP_MODE === 'synthetic-release'
    ? parsed(apiReleaseEnvironmentSchema.safeParse(process.env))
    : parsed(apiEnvironmentSchema.safeParse(process.env));
}

/** Drop credentials the API inherited but must not hold. Called at its entry. */
export function dropForeignCredentials(
  environment: Record<string, string | undefined> = process.env,
) {
  for (const key of foreignCredentials) delete environment[key];
}
