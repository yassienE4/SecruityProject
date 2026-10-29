import { createApplication } from './create-app';
import { readEnvironment } from './environment';
import { logger } from './logger';

async function main() {
  const { application, close, storage } = await createApplication();
  try {
    await application.listen(readEnvironment().API_PORT, '127.0.0.1');
  } catch (error) {
    await close();
    throw error;
  }
  logger.info({
    event: 'api.started',
    mode: 'synthetic-local-only',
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
