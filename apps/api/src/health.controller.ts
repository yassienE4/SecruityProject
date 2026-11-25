import {
  Controller,
  Get,
  Inject,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DatabaseService } from './database.service';
import { readApiEnvironment, storageGuardOptions } from './environment';
import {
  assessEncryptedDataRoot,
  observeEncryptedDataRoot,
} from './encrypted-storage';

@Controller('health')
export class HealthController {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  @Get('live')
  live() {
    return { status: 'ok', mode: 'local-foundation' };
  }

  @Get('ready')
  async ready() {
    // Readiness re-checks the encrypted data mount instead of trusting the
    // startup result: a volume unmounted after boot must stop new work.
    const storage = storageGuardOptions(readApiEnvironment());
    if (storage.mode === 'verify') {
      const assessment = assessEncryptedDataRoot(
        observeEncryptedDataRoot(storage.dataRoot ?? ''),
        { mode: 'verify', platform: process.platform },
      );
      if (!assessment.ok)
        throw new ServiceUnavailableException({
          status: 'unavailable',
          storage: assessment.reason,
        });
    }
    try {
      await this.database.$queryRaw`SELECT 1`;
      return {
        status: 'ok',
        storage: storage.mode === 'verify' ? 'verified' : 'unverified-local',
      };
    } catch {
      throw new ServiceUnavailableException({ status: 'unavailable' });
    }
  }
}
