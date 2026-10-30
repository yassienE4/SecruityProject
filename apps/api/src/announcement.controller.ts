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
  announcementCreateSchema,
  announcementListQuerySchema,
  announcementManageQuerySchema,
  announcementRetireSchema,
  announcementUpdateSchema,
} from './announcement-policy';
import { AnnouncementService } from './announcement.service';

const identifier = z.uuid();

@Controller('announcements')
export class AnnouncementController {
  constructor(
    @Inject(AnnouncementService)
    private readonly announcements: AnnouncementService,
  ) {}

  /** Reader listing: currently published, currently authorized only. */
  @Get()
  list(@Req() request: Request, @Query() query: unknown) {
    const parsed = announcementListQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException();
    return this.announcements.list(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  /** Author listing: drafts included, scoped to the caller's own offerings. */
  @Get('managed')
  managed(@Req() request: Request, @Query() query: unknown) {
    const parsed = announcementManageQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException();
    return this.announcements.managed(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  @Get(':id')
  detail(@Req() request: Request, @Param('id') id: string) {
    if (!identifier.safeParse(id).success) throw new BadRequestException();
    return this.announcements.detail(request.session.authenticatedMfa!, id);
  }

  @Post()
  create(@Req() request: Request, @Body() body: unknown) {
    const parsed = announcementCreateSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.announcements.create(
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
    const parsed = announcementUpdateSchema.safeParse(body);
    if (!identifier.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.announcements.update(
      request.session.authenticatedMfa!,
      id,
      parsed.data,
    );
  }

  @Post(':id/publish')
  publish(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = announcementRetireSchema.safeParse(body);
    if (!identifier.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.announcements.publish(
      request.session.authenticatedMfa!,
      id,
      parsed.data,
    );
  }

  @Post(':id/retire')
  retire(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = announcementRetireSchema.safeParse(body);
    if (!identifier.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.announcements.retire(
      request.session.authenticatedMfa!,
      id,
      parsed.data,
    );
  }
}
