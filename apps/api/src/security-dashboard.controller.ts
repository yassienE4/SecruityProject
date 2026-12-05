import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { SecurityDashboardService } from './security-dashboard.service';

/** SRS M10-02: aggregate security and health figures for the CISO. */
@Controller('security/dashboard')
export class SecurityDashboardController {
  constructor(
    @Inject(SecurityDashboardService)
    private readonly dashboard: SecurityDashboardService,
  ) {}

  @Get()
  read(@Req() request: Request) {
    return this.dashboard.dashboard(request.session.authenticatedMfa!);
  }
}

/** SRS M10-03: acknowledge a detection raised by the worker's rules. */
@Controller('security/alerts')
export class SecurityAlertController {
  constructor(
    @Inject(SecurityDashboardService)
    private readonly dashboard: SecurityDashboardService,
  ) {}

  @Post(':id/acknowledge')
  acknowledge(@Req() request: Request, @Param('id') id: string) {
    if (!z.uuid().safeParse(id).success) throw new BadRequestException();
    return this.dashboard.acknowledge(request.session.authenticatedMfa!, id);
  }
}
