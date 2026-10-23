import {
  Body,
  Controller,
  Inject,
  Post,
  Req,
  BadRequestException,
  HttpCode,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import {
  InvitationService,
  type OperatorAuthority,
} from './invitation.service';
import { MfaService, type PendingMfa } from './mfa.service';

declare module 'express-session' {
  interface SessionData {
    invitationOperator?: OperatorAuthority;
    mfaPending?: PendingMfa;
  }
}

const invitation = z
  .object({
    email: z
      .string()
      .trim()
      .toLowerCase()
      .email()
      .max(254)
      .endsWith('@example.invalid'),
    displayName: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[^\p{Cc}\p{Cf}]+$/u),
  })
  .strict();
const activation = z
  .object({
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    password: z.string().max(512),
  })
  .strict();

@Controller()
export class InvitationController {
  constructor(
    @Inject(InvitationService) private readonly invitations: InvitationService,
    @Inject(MfaService) private readonly mfa: MfaService,
  ) {}

  @Post('invitations/operator')
  async operator(@Req() request: Request, @Body() body: unknown) {
    const parsed = z
      .object({ credential: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .safeParse(body);
    const authority = await this.invitations.operator(
      parsed.success ? parsed.data.credential : '',
      request.ip ?? 'local',
    );
    await this.mfa.logout(
      request.session.authenticatedMfa,
      request.session.mfaPending,
    );
    await new Promise<void>((resolve, reject) =>
      request.session.regenerate((error) =>
        error ? reject(error) : resolve(),
      ),
    );
    request.session.invitationOperator = authority;
    await new Promise<void>((resolve, reject) =>
      request.session.save((error) => (error ? reject(error) : resolve())),
    );
    return { status: 'operator-ready' };
  }

  @Post('invitations')
  async invite(@Req() request: Request, @Body() body: unknown) {
    const parsed = invitation.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    await this.invitations.invite(
      request.session.invitationOperator,
      parsed.data.email,
      parsed.data.displayName,
    );
    return { status: 'invitation-processed' };
  }

  @Post('activation')
  @HttpCode(201)
  async activate(@Req() request: Request, @Body() body: unknown) {
    const parsed = activation.safeParse(body);
    const pending = await this.invitations.activate(
      parsed.success ? parsed.data.token : '',
      parsed.success ? parsed.data.password : '',
      request.ip ?? 'local',
    );
    await this.mfa.logout(
      request.session.authenticatedMfa,
      request.session.mfaPending,
    );
    await new Promise<void>((resolve, reject) =>
      request.session.regenerate((error) =>
        error ? reject(error) : resolve(),
      ),
    );
    request.session.mfaPending = pending;
    await new Promise<void>((resolve, reject) =>
      request.session.save((error) => (error ? reject(error) : resolve())),
    );
    return { status: 'mfa-required', authenticated: false };
  }
}
