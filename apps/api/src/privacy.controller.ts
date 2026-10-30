import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { PrivacyService } from './privacy.service';
import {
  evaluatorDiscussionSchema,
  privacyCompletionSchema,
  privacyDecisionSchema,
  privacyListSchema,
  privacyRecordSchema,
  retentionExtensionSchema,
  retentionJobSchema,
  retentionStatusQuerySchema,
} from './privacy-policy';

const idSchema = z.uuid();

/**
 * Privacy rights requests.
 *
 * Every route requires the caller's own live, MFA-fresh session and an exact
 * catalog-permitted governance grant, both re-read inside the committing
 * transaction. Every mutation is CSRF- and origin-protected by the shared
 * middleware chain and takes a strictly parsed, bounded body; any extra field is
 * a 400 rather than an ignored note. There is no route that deletes an account,
 * a publication, an amendment or an audit row.
 */
@Controller('privacy')
export class PrivacyController {
  constructor(
    @Inject(PrivacyService) private readonly privacy: PrivacyService,
  ) {}

  @Get('requests')
  list(@Req() request: Request, @Query() query: unknown) {
    const parsed = privacyListSchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException();
    return this.privacy.list(request.session.authenticatedMfa!, parsed.data);
  }

  @Post('requests')
  record(@Req() request: Request, @Body() body: unknown) {
    const parsed = privacyRecordSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.privacy.record(request.session.authenticatedMfa!, parsed.data);
  }

  @Post('requests/:id/decision')
  decide(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = privacyDecisionSchema.safeParse(body);
    if (!idSchema.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.privacy.decide(
      request.session.authenticatedMfa!,
      id,
      parsed.data,
    );
  }

  @Post('requests/:id/complete')
  @HttpCode(201)
  complete(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = privacyCompletionSchema.safeParse(body);
    if (!idSchema.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.privacy.complete(
      request.session.authenticatedMfa!,
      id,
      parsed.data,
    );
  }

  /**
   * Record the final assessed discussion instant that starts the 30-day clock
   * for one evaluator profile. Metadata only; it carries no assessment content.
   */
  @Post('profiles/discussion')
  @HttpCode(201)
  discussion(@Req() request: Request, @Body() body: unknown) {
    const parsed = evaluatorDiscussionSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.privacy.recordDiscussion(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  /**
   * One explicit, individually bounded extension of one profile's removal
   * instant. It cannot lengthen the global period.
   */
  @Post('retention/extensions')
  @HttpCode(201)
  extend(@Req() request: Request, @Body() body: unknown) {
    const parsed = retentionExtensionSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.privacy.extend(request.session.authenticatedMfa!, parsed.data);
  }

  @Get('retention')
  status(@Req() request: Request, @Query() query: unknown) {
    const parsed = retentionStatusQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException();
    return this.privacy.retentionStatus(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  /** A bounded, operator-triggered run of the same sweep the worker timer uses. */
  @Post('retention/run')
  @HttpCode(201)
  run(@Req() request: Request, @Body() body: unknown) {
    const parsed = retentionJobSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.privacy.runRetention(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }
}
