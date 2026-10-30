import { createQueueWorker } from './queue';
import { logger } from './logger';

async function main() {
  const worker = await createQueueWorker();
  logger.info({ event: 'worker.started', mode: 'synthetic-local-only' });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => process.exit(1), 15000);
    deadline.unref();
    try {
      await worker.close();
      clearTimeout(deadline);
    } catch {
      logger.error({ event: 'worker.stop.failed' });
      process.exitCode = 1;
    }
  };
  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
}

void main().catch(() => {
  logger.error({ event: 'worker.start.failed' });
  process.exitCode = 1;
});
