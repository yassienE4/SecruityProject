import { Controller, Get, Inject, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AccountDataService } from './account-data.service';

@Controller('account')
export class AccountDataController {
  constructor(
    @Inject(AccountDataService) private readonly data: AccountDataService,
  ) {}

  /** SRS M07-04: download your own data as JSON (needs a sign-in < 5 min old). */
  @Get('data-export')
  async export(@Req() request: Request, @Res() response: Response) {
    const body = Buffer.from(
      `${JSON.stringify(
        await this.data.export(request.session.authenticatedMfa!),
        null,
        2,
      )}\n`,
      'utf8',
    );
    response.set('Content-Type', 'application/json; charset=utf-8');
    response.set('X-Content-Type-Options', 'nosniff');
    response.set('Content-Security-Policy', "default-src 'none'; sandbox");
    response.set('Cache-Control', 'private, no-store');
    response.set(
      'Content-Disposition',
      'attachment; filename="aegis-personal-data.json"',
    );
    response.set('Content-Length', String(body.byteLength));
    response.status(200).send(body);
  }
}
