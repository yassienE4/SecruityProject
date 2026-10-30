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
  assignTeachingSchema,
  enrollSchema,
  revokeTeachingSchema,
  withdrawSchema,
} from './membership-policy';
import { MembershipService } from './membership.service';

const identifier = z.uuid();
const rosterQuery = z
  .object({
    status: z.enum(['ENROLLED', 'WITHDRAWN']).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(100),
  })
  .strict();

@Controller('memberships')
export class MembershipController {
  constructor(
    @Inject(MembershipService) private readonly membership: MembershipService,
  ) {}

  @Get()
  view(@Req() request: Request) {
    return this.membership.view(request.session.authenticatedMfa!);
  }

  @Get('offerings/:id')
  roster(
    @Req() request: Request,
    @Param('id') id: string,
    @Query() query: unknown,
  ) {
    const parsed = rosterQuery.safeParse(query);
    if (!identifier.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.membership.roster(
      request.session.authenticatedMfa!,
      id,
      parsed.data,
    );
  }

  @Post('offerings/:id/enrollments')
  enroll(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = enrollSchema.safeParse(body);
    if (!identifier.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.membership.enroll(
      request.session.authenticatedMfa!,
      id,
      parsed.data.email,
    );
  }

  @Post('offerings/:id/enrollments/:enrollmentId/withdraw')
  withdraw(
    @Req() request: Request,
    @Param('id') id: string,
    @Param('enrollmentId') enrollmentId: string,
    @Body() body: unknown,
  ) {
    const parsed = withdrawSchema.safeParse(body);
    if (
      !identifier.safeParse(id).success ||
      !identifier.safeParse(enrollmentId).success ||
      !parsed.success
    )
      throw new BadRequestException();
    return this.membership.withdraw(
      request.session.authenticatedMfa!,
      id,
      enrollmentId,
      parsed.data.expectedVersion,
    );
  }

  @Post('offerings/:id/teaching')
  assignTeaching(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = assignTeachingSchema.safeParse(body);
    if (!identifier.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.membership.assignTeaching(
      request.session.authenticatedMfa!,
      id,
      parsed.data.email,
      parsed.data.duty,
    );
  }

  @Post('offerings/:id/teaching/:assignmentId/revoke')
  revokeTeaching(
    @Req() request: Request,
    @Param('id') id: string,
    @Param('assignmentId') assignmentId: string,
    @Body() body: unknown,
  ) {
    const parsed = revokeTeachingSchema.safeParse(body);
    if (
      !identifier.safeParse(id).success ||
      !identifier.safeParse(assignmentId).success ||
      !parsed.success
    )
      throw new BadRequestException();
    return this.membership.revokeTeaching(
      request.session.authenticatedMfa!,
      id,
      assignmentId,
      parsed.data.expectedVersion,
    );
  }
}
