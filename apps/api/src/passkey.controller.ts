import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import type { RegistrationResponseJSON } from '@simplewebauthn/server';
import { PasskeyService } from './passkey.service';
import { passkeyNameSchema, registrationResponseSchema } from './webauthn';

async function save(request: Request) {
  await new Promise<void>((resolve, reject) =>
    request.session.save((error) => (error ? reject(error) : resolve())),
  );
}

/** SRS M01-07: the caller's own passkeys. */
@Controller('account/passkeys')
export class PasskeyController {
  constructor(
    @Inject(PasskeyService) private readonly passkeys: PasskeyService,
  ) {}

  @Get()
  list(@Req() request: Request) {
    return this.passkeys.list(request.session.authenticatedMfa!);
  }

  @Post('options')
  async options(@Req() request: Request) {
    const { ceremony, options } = await this.passkeys.options(
      request.session.authenticatedMfa!,
    );
    request.session.webauthn = ceremony;
    await save(request);
    return { options };
  }

  @Post()
  async register(@Req() request: Request, @Body() body: unknown) {
    const parsed = z
      .object({ name: passkeyNameSchema, response: registrationResponseSchema })
      .strict()
      .safeParse(body);
    const ceremony = request.session.webauthn;
    delete request.session.webauthn;
    await save(request);
    if (!parsed.success) throw new BadRequestException();
    return this.passkeys.register(
      request.session.authenticatedMfa!,
      ceremony,
      parsed.data.name,
      parsed.data.response as RegistrationResponseJSON,
    );
  }

  @Post(':id/revoke')
  revoke(@Req() request: Request, @Param('id') id: string) {
    if (!z.uuid().safeParse(id).success) throw new BadRequestException();
    return this.passkeys.revoke(request.session.authenticatedMfa!, id);
  }
}
