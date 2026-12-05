import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';

const target = resolve('.env');
if (existsSync(target)) {
  console.log('Existing .env retained; no credentials changed.');
} else {
  const adminPassword = randomBytes(32).toString('hex');
  const apiPassword = randomBytes(32).toString('hex');
  const workerPassword = randomBytes(32).toString('hex');
  const values = {
    APP_MODE: 'local',
    NODE_ENV: 'development',
    API_PORT: '3001',
    APP_ORIGIN: 'http://127.0.0.1:3000',
    POSTGRES_DB: 'aegis_local',
    POSTGRES_PASSWORD: adminPassword,
    BOOTSTRAP_DB_PASSWORD: randomBytes(32).toString('hex'),
    API_DB_PASSWORD: apiPassword,
    WORKER_DB_PASSWORD: workerPassword,
    MIGRATION_DATABASE_URL: `postgresql://aegis_migrator:${adminPassword}@127.0.0.1:55432/aegis_local`,
    DATABASE_URL: `postgresql://aegis_api:${apiPassword}@127.0.0.1:55432/aegis_local`,
    WORKER_DATABASE_URL: `postgresql://aegis_worker:${workerPassword}@127.0.0.1:55432/aegis_local`,
    SESSION_SECRET: randomBytes(48).toString('hex'),
    TOTP_KEY: randomBytes(32).toString('hex'),
    // Local synthetic development on a machine without a LUKS2 mount. This is
    // an explicit, labelled exception; the guard's default remains `verify` and
    // a Linux host sets AEGIS_DATA_ROOT instead of this value.
    AEGIS_STORAGE_GUARD: 'local-plaintext-exception',
    // The private-file volume. In the labelled plaintext exception the root must
    // be an explicit absolute path outside the repository; a Linux host uses
    // `dataDirectory(guard, 'private-files')` under AEGIS_DATA_ROOT instead.
    AEGIS_PRIVATE_FILES_DIR: '/private/tmp/aegis-private-files',
    // Real ClamAV from the `test` compose profile. The development stack does not
    // ship a scanner, so an unset host is a closed gate: every scan fails closed
    // and no private file becomes downloadable.
    AEGIS_CLAMD_HOST: '127.0.0.1',
    AEGIS_CLAMD_PORT: '58312',
    AEGIS_CLAMD_MAX_SIGNATURE_AGE_HOURS: '48',
    // Trusted-proxy boundary for the local edge. The value is a literal edge
    // address plus a per-deployment secret; without both, every forwarded
    // client-address header is discarded. The peer is Next.js on loopback
    // because the chain is edge (container) → Next.js :3100 → NestJS :3001;
    // the token, not the address, is what separates Next from a local client
    // that would otherwise share the same source address.
    TRUSTED_PROXY_ADDRESSES: '127.0.0.1',
    AEGIS_EDGE_TOKEN: randomBytes(32).toString('hex'),
  };
  writeFileSync(
    target,
    Object.entries(values)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n') + '\n',
    { mode: 0o600, flag: 'wx' },
  );
  console.log(
    'Created owner-readable .env for synthetic local development. Secrets were not printed.',
  );
}

const testTarget = resolve('.env.test');
if (!existsSync(testTarget)) {
  const values = readFileSync(target, 'utf8')
    .replaceAll('127.0.0.1:55432/', '127.0.0.1:55433/')
    // A separate intake directory keeps disposable test artifacts from mixing
    // with whatever the development stack has stored.
    .replace(
      'AEGIS_PRIVATE_FILES_DIR=/private/tmp/aegis-private-files',
      'AEGIS_PRIVATE_FILES_DIR=/private/tmp/aegis-private-files-test',
    )
    .replace('NODE_ENV=development', 'NODE_ENV=test');
  writeFileSync(testTarget, values + 'AEGIS_DISPOSABLE_TEST_DATABASE=1\n', {
    mode: 0o600,
    flag: 'wx',
  });
  console.log('Created isolated test configuration for loopback port 55433.');
}

for (const path of [target, testTarget]) {
  // Older ignored configurations predate the storage guard. Add the explicit
  // synthetic-local exception rather than leaving them to fail closed on a
  // development machine that has no LUKS2 volume. `verify` stays the default for
  // any configuration that does not set the variable.
  if (
    path === target &&
    !/^AEGIS_STORAGE_GUARD=/m.test(readFileSync(path, 'utf8'))
  ) {
    appendFileSync(target, '\nAEGIS_STORAGE_GUARD=local-plaintext-exception\n');
    console.log(
      'Added the labelled local plaintext storage exception; a Linux host must set AEGIS_DATA_ROOT and remove it.',
    );
  }
  if (!/^MAIL_KEY=/m.test(readFileSync(path, 'utf8'))) {
    appendFileSync(path, `\nMAIL_KEY=${randomBytes(32).toString('hex')}\n`);
  }
  // SRS M07-02: an independent key for column-level record encryption.
  if (!/^RECORD_KEY=/m.test(readFileSync(path, 'utf8'))) {
    appendFileSync(path, `\nRECORD_KEY=${randomBytes(32).toString('hex')}\n`);
  }
  // SRS M04-02: an independent Ed25519 seed for transcript signatures.
  if (!/^SIGNING_KEY=/m.test(readFileSync(path, 'utf8'))) {
    appendFileSync(path, `\nSIGNING_KEY=${randomBytes(32).toString('hex')}\n`);
  }
  // Configurations created before the private-file slice lack the intake volume
  // and scanner settings. The volume path must exist for the store to resolve in
  // the labelled plaintext exception, and the scanner is a real ClamAV instance
  // the operator starts explicitly; leaving it unset keeps every scan closed.
  if (!/^AEGIS_PRIVATE_FILES_DIR=/m.test(readFileSync(path, 'utf8'))) {
    appendFileSync(
      path,
      `\nAEGIS_PRIVATE_FILES_DIR=${path === testTarget ? '/private/tmp/aegis-private-files-test' : '/private/tmp/aegis-private-files'}\n`,
    );
    console.log(
      'Added the private-file volume path; a Linux host must use the encrypted data root instead.',
    );
  }
  if (!/^AEGIS_CLAMD_HOST=/m.test(readFileSync(path, 'utf8'))) {
    appendFileSync(
      path,
      `\nAEGIS_CLAMD_HOST=127.0.0.1\nAEGIS_CLAMD_PORT=58312\nAEGIS_CLAMD_MAX_SIGNATURE_AGE_HOURS=48\n`,
    );
    console.log(
      'Added the ClamAV endpoint; private files stay pending until that scanner is running.',
    );
  }
  // Configurations created before the edge slice lack the trusted-proxy
  // boundary. Add it explicitly so an older `.env` does not silently trust
  // every forwarded header.
  if (!/^TRUSTED_PROXY_ADDRESSES=/m.test(readFileSync(path, 'utf8'))) {
    appendFileSync(
      path,
      '\nTRUSTED_PROXY_ADDRESSES=127.0.0.1\nAEGIS_EDGE_TOKEN=' +
        randomBytes(32).toString('hex') +
        '\n',
    );
    console.log(
      'Added the trusted-proxy boundary; regenerate the token if it was ever shared.',
    );
  }
  if (!/^BOOTSTRAP_DB_PASSWORD=/m.test(readFileSync(path, 'utf8'))) {
    appendFileSync(
      path,
      `\nBOOTSTRAP_DB_PASSWORD=${randomBytes(32).toString('hex')}\n`,
    );
    console.log(
      'Added a separate local bootstrap credential; existing role credentials retained.',
    );
  }
}
