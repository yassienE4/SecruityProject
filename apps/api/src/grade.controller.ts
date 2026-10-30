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
  gradeAssignmentQuerySchema,
  gradeDraftConfirmSchema,
  gradeDraftCreateSchema,
  gradeDraftUpdateSchema,
} from './grade-policy';
import { GradeService } from './grade.service';

const identifier = z.uuid();

/**
 * HTTP surface for grade drafts and staff feedback.
 *
 * There is no route that publishes a result (#19 owns publication), and none that
 * accepts a client-supplied attempt selection, publication state or grade
 * identity: a draft names the exact attempt and the eligibility revision and
 * maximum score the author actually read, and the server refuses a mismatch
 * rather than reinterpreting it.
 */
@Controller('grades')
export class GradeController {
  constructor(
    @Inject(GradeService)
    private readonly grades: GradeService,
  ) {}

  /** The assignments the caller may mark, with each student's draft. */
  @Get('assignments')
  marking(@Req() request: Request, @Query() query: unknown) {
    const parsed = gradeAssignmentQuerySchema.safeParse(query ?? {});
    if (!parsed.success) throw new BadRequestException();
    return this.grades.marking(request.session.authenticatedMfa!, parsed.data);
  }

  /** One assignment's marking detail; a foreign or unknown id is a denial. */
  @Get('assignments/:assignmentId')
  detail(@Req() request: Request, @Param('assignmentId') assignmentId: string) {
    if (!identifier.safeParse(assignmentId).success)
      throw new BadRequestException();
    return this.grades.detail(request.session.authenticatedMfa!, assignmentId);
  }

  @Post('drafts')
  createDraft(@Req() request: Request, @Body() body: unknown) {
    const parsed = gradeDraftCreateSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.grades.createDraft(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  @Post('drafts/:draftId/update')
  updateDraft(
    @Req() request: Request,
    @Param('draftId') draftId: string,
    @Body() body: unknown,
  ) {
    const parsed = gradeDraftUpdateSchema.safeParse(body);
    if (!identifier.safeParse(draftId).success || !parsed.success)
      throw new BadRequestException();
    return this.grades.updateDraft(
      request.session.authenticatedMfa!,
      draftId,
      parsed.data,
    );
  }

  /** Reviewer sign-off. A drafting TA holds no `grade.publish` and is refused. */
  @Post('drafts/:draftId/confirm')
  confirmDraft(
    @Req() request: Request,
    @Param('draftId') draftId: string,
    @Body() body: unknown,
  ) {
    const parsed = gradeDraftConfirmSchema.safeParse(body);
    if (!identifier.safeParse(draftId).success || !parsed.success)
      throw new BadRequestException();
    return this.grades.confirmDraft(
      request.session.authenticatedMfa!,
      draftId,
      parsed.data,
    );
  }
}
