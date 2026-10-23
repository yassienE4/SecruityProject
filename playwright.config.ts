import { defineConfig, devices } from '@playwright/test';

if (
  process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
  process.env.NODE_ENV !== 'test' ||
  ['DATABASE_URL', 'WORKER_DATABASE_URL', 'MIGRATION_DATABASE_URL'].some(
    (key) => {
      const url = new URL(process.env[key] || 'http://invalid');
      return (
        !['postgres:', 'postgresql:'].includes(url.protocol) ||
        url.hostname !== '127.0.0.1' ||
        url.port !== '55433' ||
        url.pathname !== '/aegis_local' ||
        url.search !== '' ||
        url.hash !== ''
      );
    },
  )
)
  throw new Error(
    'Browser tests require pnpm test:e2e and its disposable database.',
  );

export default defineConfig({
  testDir: './tests/browser',
  fullyParallel: false,
  workers: 1,
  preserveOutput: 'never',
  use: {
    baseURL: 'http://127.0.0.1:3000',
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'node scripts/dev.mjs',
    url: 'http://127.0.0.1:3000',
    reuseExistingServer: false,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 15000 },
    timeout: 90000,
  },
});
