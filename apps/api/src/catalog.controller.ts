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
import {
  catalogQuerySchema,
  courseCreateSchema,
  courseUpdateSchema,
  offeringCreateSchema,
  offeringLifecycleSchema,
  offeringUpdateSchema,
  organizationCreateSchema,
  organizationUpdateSchema,
  termCreateSchema,
  termUpdateSchema,
} from './catalog-policy';
import { CatalogService } from './catalog.service';

const identifier = z.uuid();

@Controller('catalog')
export class CatalogController {
  constructor(
    @Inject(CatalogService) private readonly catalog: CatalogService,
  ) {}

  @Get()
  list(@Req() request: Request) {
    catalogQuerySchema.parse({});
    return this.catalog.list(request.session.authenticatedMfa!);
  }

  @Post('organizations')
  createOrganization(@Req() request: Request, @Body() body: unknown) {
    const parsed = organizationCreateSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.catalog.createOrganization(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  @Post('organizations/:id/update')
  updateOrganization(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = organizationUpdateSchema.safeParse(body);
    if (!identifier.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.catalog.updateOrganization(
      request.session.authenticatedMfa!,
      id,
      parsed.data,
    );
  }

  @Post('terms')
  createTerm(@Req() request: Request, @Body() body: unknown) {
    const parsed = termCreateSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.catalog.createTerm(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  @Post('terms/:id/update')
  updateTerm(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = termUpdateSchema.safeParse(body);
    if (!identifier.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.catalog.updateTerm(
      request.session.authenticatedMfa!,
      id,
      parsed.data,
    );
  }

  @Post('courses')
  createCourse(@Req() request: Request, @Body() body: unknown) {
    const parsed = courseCreateSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.catalog.createCourse(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  @Post('courses/:id/update')
  updateCourse(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = courseUpdateSchema.safeParse(body);
    if (!identifier.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.catalog.updateCourse(
      request.session.authenticatedMfa!,
      id,
      parsed.data,
    );
  }

  @Post('offerings')
  createOffering(@Req() request: Request, @Body() body: unknown) {
    const parsed = offeringCreateSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.catalog.createOffering(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  @Post('offerings/:id/update')
  updateOffering(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = offeringUpdateSchema.safeParse(body);
    if (!identifier.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.catalog.updateOffering(
      request.session.authenticatedMfa!,
      id,
      parsed.data,
    );
  }

  @Post('offerings/:id/lifecycle')
  lifecycle(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = offeringLifecycleSchema.safeParse(body);
    if (!identifier.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.catalog.lifecycle(
      request.session.authenticatedMfa!,
      id,
      parsed.data,
    );
  }
}
