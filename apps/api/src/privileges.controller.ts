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
import { PrivilegesService } from './privileges.service';
import {
  privilegeDecisionSchema,
  privilegeRequestSchema,
} from './privilege-policy';

@Controller('privileges')
export class PrivilegesController {
  constructor(
    @Inject(PrivilegesService) private readonly privileges: PrivilegesService,
  ) {}
  @Get()
  context(@Req() request: Request) {
    return this.privileges.context(request.session.authenticatedMfa!);
  }
  @Get('requests')
  list(@Req() request: Request) {
    return this.privileges.list(request.session.authenticatedMfa!);
  }
  @Post('requests')
  create(@Req() request: Request, @Body() body: unknown) {
    const parsed = privilegeRequestSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.privileges.request(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }
  @Post('requests/:id/decision')
  decide(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = privilegeDecisionSchema.safeParse(body);
    if (!z.uuid().safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.privileges.decide(
      request.session.authenticatedMfa!,
      id,
      parsed.data,
    );
  }
}
