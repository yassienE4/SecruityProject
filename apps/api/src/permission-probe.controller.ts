import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  BadRequestException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { PermissionsService } from './permissions.service';

const identifier = z.string().uuid();
const querySchema = z
  .object({
    kind: z.enum(['learning', 'grade', 'attempt']).default('learning'),
    offeringId: identifier.optional(),
    after: identifier.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

@Controller('permission-probe/resources')
export class PermissionProbeController {
  constructor(
    @Inject(PermissionsService)
    private readonly permissions: PermissionsService,
  ) {}

  @Get()
  list(@Req() request: Request, @Query() query: unknown) {
    const parsed = querySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException();
    return this.permissions.list(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  @Get(':id')
  async resource(@Req() request: Request, @Param('id') id: string) {
    if (!identifier.safeParse(id).success) throw new BadRequestException();
    const result = await this.permissions.resource(
      request.session.authenticatedMfa!,
      id,
    );
    if (!result) throw new ForbiddenException();
    return result;
  }

  @Get(':id/download')
  async download(
    @Req() request: Request,
    @Param('id') id: string,
    @Res() response: Response,
  ) {
    if (!identifier.safeParse(id).success) throw new BadRequestException();
    const result = await this.permissions.resource(
      request.session.authenticatedMfa!,
      id,
      true,
    );
    if (!result) throw new ForbiddenException();
    response.set(
      'Content-Disposition',
      'attachment; filename="synthetic-resource.txt"',
    );
    response.type('text/plain').send(result.label);
  }

  @Post(':id/draft')
  draft(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = z
      .object({
        version: z.number().int().nonnegative(),
        label: z.string().trim().min(1).max(120),
      })
      .strict()
      .safeParse(body);
    if (!identifier.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.permissions.draft(
      request.session.authenticatedMfa!,
      id,
      parsed.data.version,
      parsed.data.label,
    );
  }
}
