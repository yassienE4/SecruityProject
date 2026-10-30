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
  amendmentDecisionSchema,
  amendmentQuerySchema,
  amendmentRequestSchema,
} from './amendment-policy';
import { AmendmentService } from './amendment.service';

const identifier = z.uuid();

/**
 * HTTP surface for reasoned, independently approved grade amendments.
 *
 * There is no route that accepts a client-supplied student, assignment,
 * enrollment, offering, frozen maximum, requester, approver or revision number.
 * A request names the container and the revision it corrects plus the exact
 * replacement payload; a decision names only the request, the choice and the
 * version it saw. A mismatch — a different student, a changed payload, a stale
 * revision, an expired request, a lost delegation, a second decision — is a
 * refusal, never a reinterpretation, and the committed revision is always exactly
 * the payload the independent approver saw.
 */
@Controller('amendments')
export class AmendmentController {
  constructor(
    @Inject(AmendmentService)
    private readonly amendments: AmendmentService,
  ) {}

  /** The requests the caller may read: their own and those they may review. */
  @Get()
  list(@Req() request: Request, @Query() query: unknown) {
    const parsed = amendmentQuerySchema.safeParse(query ?? {});
    if (!parsed.success) throw new BadRequestException();
    return this.amendments.list(request.session.authenticatedMfa!, parsed.data);
  }

  /** One request; a foreign or unknown identifier is a uniform denial. */
  @Get(':amendmentId')
  read(@Req() request: Request, @Param('amendmentId') amendmentId: string) {
    if (!identifier.safeParse(amendmentId).success)
      throw new BadRequestException();
    return this.amendments.read(request.session.authenticatedMfa!, amendmentId);
  }

  /**
   * Propose one exact correction to one published revision. The container and
   * the revision it corrects are named; the student, assignment, offering and
   * frozen denominator are read from the container and never from the body.
   */
  @Post()
  request(@Req() request: Request, @Body() body: unknown) {
    const parsed = amendmentRequestSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.amendments.request(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  /**
   * Record the one decision. There is no payload field: a decision is about the
   * request that exists, and changing the attempt, the score, the feedback or the
   * reason is a new request rather than an edit of an approved one.
   */
  @Post(':amendmentId/decision')
  decide(
    @Req() request: Request,
    @Param('amendmentId') amendmentId: string,
    @Body() body: unknown,
  ) {
    const parsed = amendmentDecisionSchema.safeParse(body);
    if (!identifier.safeParse(amendmentId).success || !parsed.success)
      throw new BadRequestException();
    return this.amendments.decide(
      request.session.authenticatedMfa!,
      amendmentId,
      parsed.data,
    );
  }
}
