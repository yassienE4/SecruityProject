import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { MfaService } from './mfa.service';
import { InvitationService } from './invitation.service';
import { AuthController } from './auth.controller';
import { HealthController } from './health.controller';
import { InvitationController } from './invitation.controller';
import { LocalProbeController } from './local-probe.controller';
import { TranscriptVerificationController } from './transcript-verification.controller';

export const TOKEN_AUTHORIZED = 'aegis:token-authorized';

/**
 * Marks a handler whose authorization boundary is a purpose-bound, single-use
 * token rather than a session. Used only by recovery completion and password
 * reset; both still require the session-bound CSRF token and expected origin,
 * and both finish in a restricted MFA state rather than an authenticated one.
 */
export function TokenAuthorized(): MethodDecorator {
  return (target, key, descriptor) => {
    Reflect.defineMetadata(TOKEN_AUTHORIZED, true, descriptor.value as object);
    return descriptor;
  };
}

const publicControllers = new Set<unknown>([
  AuthController,
  HealthController,
  InvitationController,
  LocalProbeController,
  // SRS M04-02: a third party checks a transcript without an account.
  TranscriptVerificationController,
]);

@Injectable()
export class MfaGuard implements CanActivate {
  constructor(
    @Inject(MfaService) private readonly mfa: MfaService,
    @Inject(InvitationService) private readonly invitations: InvitationService,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext) {
    if (publicControllers.has(context.getClass())) return true;
    if (
      this.reflector.get<boolean>(TOKEN_AUTHORIZED, context.getHandler()) ===
      true
    )
      return true;
    const request = context.switchToHttp().getRequest<Request>();
    // Binding first, so a suspended or hijacked session does not even refresh
    // its idle timer (SRS M06-05).
    if (
      (await this.mfa.binding(
        request.session.authenticatedMfa,
        request.get('user-agent'),
        request.ip,
      )) !== 'bound'
    ) {
      await this.invitations.denied('auth.session.binding');
      throw new ForbiddenException();
    }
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
