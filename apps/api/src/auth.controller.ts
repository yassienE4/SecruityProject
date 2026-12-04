import { Body, Controller, Get, Inject, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { MfaService, type AuthenticatedMfa } from './mfa.service';
import { generateToken } from './security';
import { sessionCookie } from './session-policy';

declare module 'express-session' {
  interface SessionData {
    authenticatedMfa?: AuthenticatedMfa;
  }
}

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

@Controller('auth')
export class AuthController {
  constructor(@Inject(MfaService) private readonly mfa: MfaService) {}

  @Get('csrf')
  csrf(@Req() request: Request) {
    return { csrfToken: generateToken(request) };
  }

  @Get('session-policy')
  policy(@Req() request: Request) {
    return this.mfa.sessionPolicy(request.session.authenticatedMfa);
  }

  @Post('freshness')
  async freshness(@Req() request: Request, @Res() response: Response) {
    const policy = await this.mfa.sessionPolicy(
      request.session.authenticatedMfa,
      { sensitive: true },
    );
    const fresh = policy.status === 'authenticated' && policy.fresh;
    return response
      .status(fresh ? 201 : 403)
      .json({ status: fresh ? 'fresh' : 'reauthentication-required' });
  }

  @Post('password')
  async password(@Req() request: Request, @Body() body: unknown) {
    const parsed = z
      .object({
        email: z.string().trim().toLowerCase().email().max(254),
        password: z.string().min(1).max(512),
      })
      .strict()
      .safeParse(body);
    const pending = await this.mfa.password(
      parsed.success ? parsed.data.email : '',
      parsed.success ? parsed.data.password : '',
      request.ip ?? 'local',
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

  @Post('enrollment')
  enrollment(@Req() request: Request) {
    return this.mfa.enrollment(
      request.session.mfaPending,
      request.ip ?? 'local',
    );
  }

  @Post('factor')
  async factor(@Req() request: Request, @Body() body: unknown) {
    const parsed = z
      .object({
        code: z.string().min(1).max(64),
        method: z.enum(['totp', 'recovery']),
      })
      .strict()
      .safeParse(body);
    const result = await this.mfa.factor(
      request.session.mfaPending,
      parsed.success ? parsed.data.code : '',
      parsed.success ? parsed.data.method : 'totp',
      request.ip ?? 'local',
      request.get('user-agent'),
    );
    await rotate(request);
    request.session.authenticatedMfa = result.authenticated;
    await save(request);
    return {
      status: 'authenticated',
      ...(result.recoveryCodes ? { recoveryCodes: result.recoveryCodes } : {}),
    };
  }

  @Get('session')
  async session(@Req() request: Request) {
    const binding = await this.mfa.binding(
      request.session.authenticatedMfa,
      request.get('user-agent'),
      request.ip,
    );
    if (binding === 'step-up-required') return { status: 'step-up-required' };
    return {
      status: await this.mfa.session(
        request.session.authenticatedMfa,
        request.session.mfaPending,
      ),
    };
  }

  /**
   * SRS M06-05: a session whose network changed is suspended until its holder
   * proves their second factor again. Success rebinds the session to the new
   * network and issues a new session identifier (fixation defence on the
   * re-elevation, M06-01).
   */
  @Post('step-up')
  async stepUp(@Req() request: Request, @Body() body: unknown) {
    const parsed = z
      .object({
        code: z.string().min(1).max(64),
        method: z.enum(['totp', 'recovery']),
      })
      .strict()
      .safeParse(body);
    const authenticated = request.session.authenticatedMfa;
    await this.mfa.stepUp(
      authenticated,
      parsed.success ? parsed.data.code : '',
      parsed.success ? parsed.data.method : 'totp',
      request.get('user-agent'),
      request.ip ?? 'local',
    );
    await rotate(request);
    request.session.authenticatedMfa = authenticated;
    await save(request);
    return { status: 'authenticated' };
  }

  @Post('logout')
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    await this.mfa.logout(
      request.session.authenticatedMfa,
      request.session.mfaPending,
    );
    await new Promise<void>((resolve, reject) =>
      request.session.destroy((error) => (error ? reject(error) : resolve())),
    );
    const { name, cookie } = sessionCookie(false);
    const { maxAge: _maxAge, ...clearOptions } = cookie;
    response.clearCookie(name, clearOptions);
    return { status: 'signed-out' };
  }
}

@Controller('learning')
export class LearningController {
  @Get()
  learning() {
    return { status: 'available' };
  }
}
