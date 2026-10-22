import { Module } from '@nestjs/common';
import { AuditService } from './audit.service';
import { DatabaseService } from './database.service';
import { HealthController } from './health.controller';
import { LocalProbeController } from './local-probe.controller';
import { InvitationController } from './invitation.controller';
import { InvitationService } from './invitation.service';
import { APP_GUARD } from '@nestjs/core';
import { AuthController, LearningController } from './auth.controller';
import { MfaService } from './mfa.service';
import { MfaGuard } from './mfa.guard';

@Module({
  controllers: [
    HealthController,
    LocalProbeController,
    InvitationController,
    AuthController,
    LearningController,
  ],
  providers: [
    DatabaseService,
    AuditService,
    InvitationService,
    MfaService,
    { provide: APP_GUARD, useClass: MfaGuard },
  ],
})
export class AppModule {}
