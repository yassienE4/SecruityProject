import {
  dropForeignCredentials,
  environmentSchema,
  readApiEnvironment,
} from '../../src/environment';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const validEnvironment = {
  APP_MODE: 'local',
  NODE_ENV: 'development',
  API_PORT: '3001',
  APP_ORIGIN: 'http://127.0.0.1:3000',
  DATABASE_URL: 'postgresql://synthetic:synthetic@127.0.0.1:55432/aegis_local',
  WORKER_DATABASE_URL:
    'postgresql://synthetic:synthetic@127.0.0.1:55432/aegis_local',
  MIGRATION_DATABASE_URL:
    'postgresql://synthetic:synthetic@127.0.0.1:55432/aegis_local',
  SESSION_SECRET: 'a'.repeat(96),
  TOTP_KEY: 'b'.repeat(64),
  MAIL_KEY: 'c'.repeat(64),
};

describe('API process configuration', () => {
  it('neither returns nor keeps another process\u2019s database identity', () => {
    const original = { ...process.env };
    try {
      Object.assign(process.env, validEnvironment, {
        AEGIS_STORAGE_GUARD: 'local-plaintext-exception',
        AEGIS_PRIVATE_FILES_DIR: '/private/tmp/aegis-unit-api-environment',
      });
      dropForeignCredentials();
      const environment = readApiEnvironment();
      expect(environment.DATABASE_URL).toBe(validEnvironment.DATABASE_URL);
      for (const key of ['WORKER_DATABASE_URL', 'MIGRATION_DATABASE_URL']) {
        expect(environment).not.toHaveProperty(key);
        // Reading the shared .env must not put it back.
        expect(process.env[key]).toBeUndefined();
      }
    } finally {
      for (const key of Object.keys(process.env))
        if (!(key in original)) delete process.env[key];
      Object.assign(process.env, original);
    }
  });
});

describe('local-only configuration', () => {
  it('accepts the synthetic loopback configuration', () => {
    expect(environmentSchema.safeParse(validEnvironment).success).toBe(true);
  });

  it.each(['DATABASE_URL', 'WORKER_DATABASE_URL', 'MIGRATION_DATABASE_URL'])(
    'reports malformed %s as invalid instead of throwing from validation',
    (key) => {
      expect(
        environmentSchema.safeParse({
          ...validEnvironment,
          NODE_ENV: 'test',
          [key]: 'not-a-url',
        }).success,
      ).toBe(false);
    },
  );

  it.each(['DATABASE_URL', 'WORKER_DATABASE_URL', 'MIGRATION_DATABASE_URL'])(
    'rejects a mixed disposable/development target in %s even outside the root runner',
    (key) => {
      const disposable = validEnvironment.DATABASE_URL.replace(
        ':55432/',
        ':55433/',
      );
      expect(
        environmentSchema.safeParse({
          ...validEnvironment,
          NODE_ENV: 'test',
          DATABASE_URL: disposable,
          WORKER_DATABASE_URL: disposable,
          MIGRATION_DATABASE_URL: disposable,
          [key]: validEnvironment.DATABASE_URL,
        }).success,
      ).toBe(false);
    },
  );

  it.each([
    { NODE_ENV: 'production' },
    { APP_MODE: 'production' },
    { APP_ORIGIN: 'https://example.com' },
    {
      DATABASE_URL:
        'postgresql://synthetic:synthetic@remote.example/aegis_local',
    },
    {
      WORKER_DATABASE_URL:
        'postgresql://synthetic:synthetic@127.0.0.1/other_database',
    },
    { MIGRATION_DATABASE_URL: 'https://127.0.0.1/aegis_local' },
    { SESSION_SECRET: 'short' },
    { TOTP_KEY: 'short' },
  ])('rejects unsafe or incomplete local configuration: %j', (change) => {
    expect(
      environmentSchema.safeParse({ ...validEnvironment, ...change }).success,
    ).toBe(false);
  });

  it.each(['DATABASE_URL', 'WORKER_DATABASE_URL', 'MIGRATION_DATABASE_URL'])(
    'rejects driver target overrides in %s',
    (key) => {
      for (const suffix of [
        '?host=remote.example.invalid&port=5432',
        '?dbname=other',
        '?options=-csearch_path=public',
        '#ignored',
      ]) {
        expect(
          environmentSchema.safeParse({
            ...validEnvironment,
            [key]: validEnvironment.DATABASE_URL + suffix,
          }).success,
        ).toBe(false);
      }
    },
  );

  it.each(['DATABASE_URL', 'WORKER_DATABASE_URL', 'MIGRATION_DATABASE_URL'])(
    'rejects a disposable-runner override in %s before invoking Docker or migrations',
    (key) => {
      const directory = mkdtempSync(join(tmpdir(), 'aegis-database-guard-'));
      try {
        writeFileSync(join(directory, '.env.test'), '', { mode: 0o600 });
        const databaseUrl = validEnvironment.DATABASE_URL.replace(
          ':55432/',
          ':55433/',
        );
        const result = spawnSync(
          process.execPath,
          [resolve(__dirname, '../../../../scripts/test-integration.mjs')],
          {
            cwd: directory,
            env: {
              ...process.env,
              ...validEnvironment,
              DATABASE_URL: databaseUrl,
              WORKER_DATABASE_URL: databaseUrl,
              MIGRATION_DATABASE_URL: databaseUrl,
              AEGIS_DISPOSABLE_TEST_DATABASE: '1',
              [key]: databaseUrl + '?host=remote.example.invalid&port=5432',
            },
            encoding: 'utf8',
            timeout: 3000,
          },
        );
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          'Integration tests require the dedicated disposable database',
        );
        expect(result.stdout).toBe('');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
