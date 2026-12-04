import { Controller, Get, Inject, Req } from '@nestjs/common';
import type { Request } from 'express';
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
