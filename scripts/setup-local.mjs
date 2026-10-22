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
    .replace('NODE_ENV=development', 'NODE_ENV=test');
  writeFileSync(testTarget, values + 'AEGIS_DISPOSABLE_TEST_DATABASE=1\n', {
    mode: 0o600,
    flag: 'wx',
  });
  console.log('Created isolated test configuration for loopback port 55433.');
}

for (const path of [target, testTarget]) {
  if (!/^MAIL_KEY=/m.test(readFileSync(path, 'utf8'))) {
    appendFileSync(path, `\nMAIL_KEY=${randomBytes(32).toString('hex')}\n`);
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
