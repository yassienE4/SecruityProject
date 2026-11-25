import {
  effectiveStorageGuardMode,
  environmentSchema,
  releaseEnvironmentSchema,
  syntheticCommandAllowed,
} from '../../src/environment';
import { notificationEndpoint } from '../../src/notification';

const release = {
  APP_MODE: 'synthetic-release',
  NODE_ENV: 'production',
  API_PORT: '3001',
  APP_ORIGIN: 'https://aegis.example.test',
  TRUSTED_PROXY_ADDRESSES: '172.30.20.10',
  AEGIS_EDGE_TOKEN: 'a'.repeat(64),
  DATABASE_URL: 'postgresql://aegis_api:synthetic@postgres:5432/aegis_local',
  AEGIS_DATA_ROOT: '/srv/aegis-data',
  AEGIS_KEYRING_FILE: '/run/aegis/keys/keyring.json',
};

describe('synthetic release configuration', () => {
  it('accepts the release contract and grants no omitted database identity', () => {
    const parsed = releaseEnvironmentSchema.parse(release);
    expect(parsed.MIGRATION_DATABASE_URL).toContain('not-granted');
    expect(effectiveStorageGuardMode(parsed)).toBe('verify');
  });

  it('is never accepted by the local contract', () => {
    expect(environmentSchema.safeParse(release).success).toBe(false);
  });

  it.each([
    { NODE_ENV: 'development' },
    { APP_MODE: 'local' },
    { APP_ORIGIN: 'http://aegis.example.test' },
    { APP_ORIGIN: 'https://aegis.example.test/path' },
    { APP_ORIGIN: 'https://aegis.example.test:8443' },
    { TRUSTED_PROXY_ADDRESSES: '0.0.0.0/0' },
    { TRUSTED_PROXY_ADDRESSES: '172.30.20.10,172.30.20.11' },
    { TRUSTED_PROXY_ADDRESSES: undefined },
    { AEGIS_EDGE_TOKEN: undefined },
    { DATABASE_URL: 'postgresql://a:b@remote.example:5432/aegis_local' },
    { DATABASE_URL: 'postgresql://a:b@127.0.0.1:55432/aegis_local' },
    { AEGIS_STORAGE_GUARD: 'local-plaintext-exception' },
    { AEGIS_PRIVATE_FILES_DIR: '/tmp/files' },
    { AEGIS_DISPOSABLE_TEST_DATABASE: '1' },
    { AEGIS_DATA_ROOT: undefined },
    { AEGIS_KEYRING_FILE: undefined },
    { AEGIS_CLAMD_HOST: 'scanner.example' },
  ])('refuses %j', (change) => {
    expect(
      releaseEnvironmentSchema.safeParse({ ...release, ...change }).success,
    ).toBe(false);
  });

  it('needs the explicit opt-in before a synthetic command runs in a release', () => {
    expect(syntheticCommandAllowed(release)).toBe(false);
    expect(
      syntheticCommandAllowed({ ...release, AEGIS_SYNTHETIC_DEMO: '1' }),
    ).toBe(true);
    expect(
      syntheticCommandAllowed({
        APP_MODE: 'production',
        NODE_ENV: 'production',
        AEGIS_SYNTHETIC_DEMO: '1',
      }),
    ).toBe(false);
  });

  it('delivers only to the private mail-capture service', () => {
    expect(notificationEndpoint(release)).toBe(
      'http://mailpit:8025/api/v1/send',
    );
  });
});
