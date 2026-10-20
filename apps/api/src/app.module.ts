import { Module } from '@nestjs/common';
import { AuditService } from './audit.service';
import { DatabaseService } from './database.service';
import { HealthController } from './health.controller';
import { LocalProbeController } from './local-probe.controller';

@Module({
  controllers: [HealthController, LocalProbeController],
  providers: [DatabaseService, AuditService],
})
export class AppModule {}
