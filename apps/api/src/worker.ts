import { createQueueWorker } from './queue';
import { logger } from './logger';
import { createInvitationMailDispatcher } from './invitation-mail';
import { createSecurityMailDispatcher } from './security-mail';

async function main() {
  const worker = await createQueueWorker();
  const mail = createInvitationMailDispatcher();
  const security = createSecurityMailDispatcher();
  const mailInterval = setInterval(
    () =>
      void Promise.all([mail.dispatch(), security.dispatch()]).catch(() =>
        logger.error({ event: 'invitation.mail.failed' }),
      ),
    1000,
  );
  logger.info({ event: 'worker.started', mode: 'synthetic-local-only' });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(mailInterval);
    const deadline = setTimeout(() => process.exit(1), 15000);
    deadline.unref();
    try {
      await Promise.all([worker.close(), mail.close(), security.close()]);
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
