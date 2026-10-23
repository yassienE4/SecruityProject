import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';
import { MfaService } from './mfa.service';
import { InvitationService } from './invitation.service';
import { AuthController } from './auth.controller';
import { HealthController } from './health.controller';
import { InvitationController } from './invitation.controller';
import { LocalProbeController } from './local-probe.controller';

const publicControllers = new Set<unknown>([
  AuthController,
  HealthController,
  InvitationController,
  LocalProbeController,
]);

@Injectable()
export class MfaGuard implements CanActivate {
  constructor(
    @Inject(MfaService) private readonly mfa: MfaService,
    @Inject(InvitationService) private readonly invitations: InvitationService,
  ) {}

  async canActivate(context: ExecutionContext) {
    if (publicControllers.has(context.getClass())) return true;
    const request = context.switchToHttp().getRequest<Request>();
    if (
      (await this.mfa.session(
        request.session.authenticatedMfa,
        undefined,
        true,
      )) === 'authenticated'
    )
      return true;
    await this.invitations.denied('auth.resource');
    throw new ForbiddenException();
  }
}
