import { Module } from '@nestjs/common';
import { AuditService } from './audit.service';
import { DatabaseService } from './database.service';
import { HealthController } from './health.controller';
import { LocalProbeController } from './local-probe.controller';
import { InvitationController } from './invitation.controller';
import { InvitationService } from './invitation.service';

@Module({
  controllers: [HealthController, LocalProbeController, InvitationController],
  providers: [DatabaseService, AuditService, InvitationService],
})
export class AppModule {}
