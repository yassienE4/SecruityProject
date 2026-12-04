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
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { renderTranscriptCsv, renderTranscriptPdf } from './transcript';
import { z } from 'zod';
import {
  gradeAssignmentQuerySchema,
  gradeDraftApproveSchema,
  gradeDraftConfirmSchema,
  gradeDraftCreateSchema,
  gradeDraftUpdateSchema,
} from './grade-policy';
import {
  gradePublishSchema,
  gradeResultQuerySchema,
} from './publication-policy';
import { GradeService } from './grade.service';

const identifier = z.uuid();

/**
 * HTTP surface for grade drafts, staff feedback and grade publication.
 *
 * There is no route that accepts a client-supplied attempt selection, publication
 * state, published score or grade identity: a draft names the exact attempt and
 * the eligibility revision and maximum score the author actually read, and a
 * publication names the exact draft version it is releasing. A mismatch is a
 * refusal, never a reinterpretation, and the published value is always the stored
 * confirmed draft's.
 */
@Controller('grades')
export class GradeController {
  constructor(
    @Inject(GradeService)
    private readonly grades: GradeService,
  ) {}

  /**
   * The caller's own released results and history. This is the *only* read a
   * student has of a mark; it requires the reviewed self-read action and a live
   * enrollment, and it never returns a draft or another student's result.
   */
  @Get('results')
  myResults(@Req() request: Request, @Query() query: unknown) {
    const parsed = gradeResultQuerySchema.safeParse(query ?? {});
    if (!parsed.success) throw new BadRequestException();
    return this.grades.myResults(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  /**
   * SRS M04-01: the caller's own transcript as a PDF or CSV download, scoped by
   * the same self-read rule as `results`. Attachment framing, no sniffing, no
   * caching, and a sandbox CSP in case a browser renders it anyway.
   */
  @Get('transcript')
  async transcript(
    @Req() request: Request,
    @Query() query: unknown,
    @Res() response: Response,
  ) {
    const parsed = z
      .object({ format: z.enum(['pdf', 'csv']).default('pdf') })
      .strict()
      .safeParse(query ?? {});
    if (!parsed.success) throw new BadRequestException();
    const transcript = await this.grades.transcript(
      request.session.authenticatedMfa!,
    );
    const pdf = parsed.data.format === 'pdf';
    const bytes = pdf
      ? renderTranscriptPdf(transcript)
      : renderTranscriptCsv(transcript);
    response.set(
      'Content-Type',
      pdf ? 'application/pdf' : 'text/csv; charset=utf-8',
    );
    response.set('X-Content-Type-Options', 'nosniff');
    response.set('Content-Security-Policy', "default-src 'none'; sandbox");
    response.set('Cache-Control', 'private, no-store');
    response.set(
      'Content-Disposition',
      `attachment; filename="aegis-transcript.${parsed.data.format}"`,
    );
    response.set('Content-Length', String(bytes.byteLength));
    response.status(200).send(bytes);
  }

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

  /** SRS M03-03: confirmed drafts awaiting this session's independent approval. */
  @Get('approvals')
  approvals(@Req() request: Request) {
    return this.grades.approvals(request.session.authenticatedMfa!);
  }

  /**
   * SRS M03-03: an academic manager or course coordinator approves the exact
   * confirmed version. The marker, the confirmer and the student are refused.
   */
  @Post('drafts/:draftId/approve')
  approve(
    @Req() request: Request,
    @Param('draftId') draftId: string,
    @Body() body: unknown,
  ) {
    const parsed = gradeDraftApproveSchema.safeParse(body);
    if (!identifier.safeParse(draftId).success || !parsed.success)
      throw new BadRequestException();
    return this.grades.approveDraft(
      request.session.authenticatedMfa!,
      draftId,
      parsed.data,
    );
  }

  /**
   * Publication. This is the point at which the mark becomes irreversible for the
   * student, so the body names exactly the eligibility revision, maximum score
   * and draft version the instructor saw. A TA, a self-marking person and a
   * revoked or cross-scope teacher are refused by the same reviewed `grade.publish`
   * predicate the sign-off uses.
   */
  @Post('drafts/:draftId/publish')
  publish(
    @Req() request: Request,
    @Param('draftId') draftId: string,
    @Body() body: unknown,
  ) {
    const parsed = gradePublishSchema.safeParse(body);
    if (!identifier.safeParse(draftId).success || !parsed.success)
      throw new BadRequestException();
    return this.grades.publish(
      request.session.authenticatedMfa!,
      draftId,
      parsed.data,
    );
  }
}
