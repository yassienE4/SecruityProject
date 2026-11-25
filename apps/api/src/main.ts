import { createApplication } from './create-app';
import { dropForeignCredentials, readApiEnvironment } from './environment';
import { logger } from './logger';

async function main() {
  dropForeignCredentials();
  const { application, close, storage } = await createApplication();
  try {
    const environment = readApiEnvironment();
    // A release container publishes no port; only its private network can
    // reach this listener. Everywhere else the API stays on loopback.
    await application.listen(
      environment.API_PORT,
      environment.APP_MODE === 'synthetic-release' ? '0.0.0.0' : '127.0.0.1',
    );
  } catch (error) {
    await close();
    throw error;
  }
  logger.info({
    event: 'api.started',
    mode: readApiEnvironment().APP_MODE,
    storageGuard: 'mode' in storage ? storage.mode : 'unverified',
  });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => process.exit(1), 15000);
    deadline.unref();
    try {
      await close();
      clearTimeout(deadline);
    } catch {
      logger.error({ event: 'api.stop.failed' });
      process.exitCode = 1;
    }
  };
  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
}

void main().catch(() => {
  logger.error({ event: 'api.start.failed' });
  process.exitCode = 1;
});
