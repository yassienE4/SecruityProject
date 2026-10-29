import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { RecoveryService } from './recovery.service';
import { MfaService } from './mfa.service';
import { TokenAuthorized } from './mfa.guard';
import {
  lifecycleSchema,
  recoveryDecisionSchema,
  recoveryRecordSchema,
  signOutEverywhereSchema,
} from './recovery-policy';

const tokenAndPassword = z
  .object({
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    password: z.string().max(512),
  })
  .strict();
const accountTarget = z
  .object({
    accountEmail: z.string().trim().toLowerCase().email().max(254),
  })
  .strict();

async function rotate(request: Request) {
  await new Promise<void>((resolve, reject) =>
    request.session.regenerate((error) => (error ? reject(error) : resolve())),
  );
}
async function save(request: Request) {
  await new Promise<void>((resolve, reject) =>
    request.session.save((error) => (error ? reject(error) : resolve())),
  );
}

@Controller('recovery')
export class RecoveryController {
  constructor(
    @Inject(RecoveryService) private readonly recovery: RecoveryService,
    @Inject(MfaService) private readonly mfa: MfaService,
  ) {}

  /** Officer-visible recovery queue plus the actions the caller actually holds. */
  @Get('requests')
  list(@Req() request: Request) {
    return this.recovery.list(request.session.authenticatedMfa!);
  }

  @Post('requests')
  record(@Req() request: Request, @Body() body: unknown) {
    const parsed = recoveryRecordSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.recovery.record(request.session.authenticatedMfa!, parsed.data);
  }

  @Post('requests/:id/decision')
  decide(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = recoveryDecisionSchema.safeParse(body);
    if (!z.uuid().safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.recovery.decide(
      request.session.authenticatedMfa!,
      id,
      parsed.data,
    );
  }

  /**
   * Token-bearing completion. The token is the authorization boundary; the
   * resulting session is only an MFA-enrollment state, never ordinary access.
   */
  @Post('complete')
  @HttpCode(201)
  @TokenAuthorized()
  async complete(@Req() request: Request, @Body() body: unknown) {
    const parsed = tokenAndPassword.safeParse(body);
    const pending = await this.recovery.complete(
      parsed.success ? parsed.data.token : '',
      parsed.success ? parsed.data.password : '',
    );
    await this.mfa.logout(
      request.session.authenticatedMfa,
      request.session.mfaPending,
    );
    await rotate(request);
    request.session.mfaPending = pending;
    await save(request);
    return { status: 'mfa-required', authenticated: false };
  }
}

@Controller('credentials')
export class CredentialController {
  constructor(
    @Inject(RecoveryService) private readonly recovery: RecoveryService,
    @Inject(MfaService) private readonly mfa: MfaService,
  ) {}

  /**
   * Reset a password with a purpose-bound token. This revokes factors, codes
   * and sessions and ends in mandatory MFA enrollment; it can never sign the
   * caller in.
   */
  @Post('password-reset')
  @HttpCode(201)
  @TokenAuthorized()
  async resetPassword(@Req() request: Request, @Body() body: unknown) {
    const parsed = tokenAndPassword.safeParse(body);
    const pending = await this.recovery.resetPassword(
      parsed.success ? parsed.data.token : '',
      parsed.success ? parsed.data.password : '',
    );
    await this.mfa.logout(
      request.session.authenticatedMfa,
      request.session.mfaPending,
    );
    await rotate(request);
    request.session.mfaPending = pending;
    await save(request);
    return { status: 'mfa-required', authenticated: false };
  }
}

@Controller('accounts')
export class LifecycleController {
  constructor(
    @Inject(RecoveryService) private readonly recovery: RecoveryService,
  ) {}

  @Post('lifecycle/suspend')
  suspend(@Req() request: Request, @Body() body: unknown) {
    const parsed = lifecycleSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.recovery.suspend(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  @Post('lifecycle/close')
  close(@Req() request: Request, @Body() body: unknown) {
    const parsed = lifecycleSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.recovery.close(request.session.authenticatedMfa!, parsed.data);
  }

  @Post('sessions/revoke-all')
  revokeAll(@Req() request: Request, @Body() body: unknown) {
    if (!signOutEverywhereSchema.safeParse(body).success)
      throw new BadRequestException();
    return this.recovery.signOutEverywhere(request.session.authenticatedMfa!);
  }

  @Post('sessions/revoke-all/target')
  revokeTarget(@Req() request: Request, @Body() body: unknown) {
    const parsed = accountTarget.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.recovery.signOutEverywhere(
      request.session.authenticatedMfa!,
      parsed.data.accountEmail,
    );
  }
}
