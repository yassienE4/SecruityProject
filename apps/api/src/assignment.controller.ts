import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import {
  assignmentCreateSchema,
  assignmentQuerySchema,
  assignmentUpdateSchema,
  extensionCreateSchema,
  extensionUpdateSchema,
} from './assignment-policy';
import { AssignmentService } from './assignment.service';

const identifier = z.uuid();

@Controller('assignments')
export class AssignmentController {
  constructor(
    @Inject(AssignmentService)
    private readonly assignments: AssignmentService,
  ) {}

  /** The caller's own assignments with their own effective deadlines. */
  @Get()
  mine(@Req() request: Request, @Query() query: unknown) {
    const parsed = assignmentQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException();
    return this.assignments.mine(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  /** Author listing: the offerings the caller currently teaches, drafts included. */
  @Get('managed')
  managed(@Req() request: Request, @Query() query: unknown) {
    const parsed = assignmentQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException();
    return this.assignments.managed(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  @Get(':id')
  detail(@Req() request: Request, @Param('id') id: string) {
    if (!identifier.safeParse(id).success) throw new BadRequestException();
    return this.assignments.detail(request.session.authenticatedMfa!, id);
  }

  @Post()
  create(@Req() request: Request, @Body() body: unknown) {
    const parsed = assignmentCreateSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.assignments.create(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  @Post(':id/update')
  update(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = assignmentUpdateSchema.safeParse(body);
    if (!identifier.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.assignments.update(
      request.session.authenticatedMfa!,
      id,
      parsed.data,
    );
  }

  @Post(':id/extensions')
  recordExtension(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = extensionCreateSchema.safeParse(body);
    if (!identifier.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.assignments.recordExtension(
      request.session.authenticatedMfa!,
      id,
      parsed.data,
    );
  }

  @Post(':id/extensions/:extensionId/update')
  updateExtension(
    @Req() request: Request,
    @Param('id') id: string,
    @Param('extensionId') extensionId: string,
    @Body() body: unknown,
  ) {
    const parsed = extensionUpdateSchema.safeParse(body);
    if (
      !identifier.safeParse(id).success ||
      !identifier.safeParse(extensionId).success ||
      !parsed.success
    )
      throw new BadRequestException();
    return this.assignments.updateExtension(
      request.session.authenticatedMfa!,
      id,
      extensionId,
      parsed.data,
    );
  }
}
