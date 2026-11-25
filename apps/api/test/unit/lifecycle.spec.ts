import { NestFactory } from '@nestjs/core';
import { PgBoss } from 'pg-boss';
import { Pool } from 'pg';
import { createApplication } from '../../src/create-app';
import * as configuration from '../../src/environment';
import { createQueueWorker } from '../../src/queue';

const environment = {
  APP_MODE: 'local' as const,
  NODE_ENV: 'test' as const,
  API_PORT: 3001,
  APP_ORIGIN: 'http://127.0.0.1:3000' as const,
  DATABASE_URL: 'postgresql://synthetic:synthetic@127.0.0.1:55433/aegis_local',
  WORKER_DATABASE_URL:
    'postgresql://synthetic:synthetic@127.0.0.1:55433/aegis_local',
  MIGRATION_DATABASE_URL:
    'postgresql://synthetic:synthetic@127.0.0.1:55433/aegis_local',
  SESSION_SECRET: 'a'.repeat(96),
  TOTP_KEY: 'b'.repeat(64),
  MAIL_KEY: 'c'.repeat(64),
  AEGIS_STORAGE_GUARD: 'local-plaintext-exception' as const,
  AEGIS_PRIVATE_FILES_DIR: '/private/tmp/aegis-unit-lifecycle-private-files',
};

describe('initialization failure cleanup', () => {
  beforeEach(() => {
    jest.spyOn(configuration, 'readEnvironment').mockReturnValue(environment);
    jest
      .spyOn(configuration, 'readApiEnvironment')
      .mockReturnValue(environment);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each(['start', 'work'] as const)(
    'closes queue and receipt pools when %s fails',
    async (stage) => {
      const failure = new Error('Synthetic initialization failure');
      const start = jest
        .spyOn(PgBoss.prototype, 'start')
        .mockImplementation(async function (this: PgBoss) {
          return this;
        });
      const work = jest
        .spyOn(PgBoss.prototype, 'work')
        .mockResolvedValue('synthetic-worker');
      const stop = jest.spyOn(PgBoss.prototype, 'stop').mockResolvedValue();
      const end = jest.spyOn(Pool.prototype, 'end');
      if (stage === 'start') start.mockRejectedValue(failure);
      else work.mockRejectedValue(failure);
      await expect(createQueueWorker()).rejects.toThrow(failure);
      expect(stop).toHaveBeenCalledWith({ graceful: false });
      expect(end).toHaveBeenCalledTimes(1);
    },
  );

  it('closes the session pool when Nest creation fails', async () => {
    jest
      .spyOn(NestFactory, 'create')
      .mockRejectedValue(new Error('Synthetic app failure'));
    const end = jest.spyOn(Pool.prototype, 'end');
    await expect(createApplication()).rejects.toThrow('Synthetic app failure');
    expect(end).toHaveBeenCalledTimes(1);
  });
});
