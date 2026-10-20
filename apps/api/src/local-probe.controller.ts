import { Controller, Get, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { generateToken } from './security';

@Controller('local-probe')
export class LocalProbeController {
  @Get('csrf')
  csrf(@Req() request: Request) {
    return { csrfToken: generateToken(request) };
  }

  @Post('echo')
  echo() {
    return { status: 'csrf-verified', authenticated: false };
  }
}
