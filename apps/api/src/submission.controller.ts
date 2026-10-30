import {
  BadRequestException,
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
  staffInspectionQuerySchema,
  submissionQuerySchema,
} from './submission-policy';
import { SubmissionService } from './submission.service';
import { assignmentUploadFields, receiveUpload } from './private-file-upload';
import { privateFilesGuard, privateFilesRoot } from './private-file-store';

const identifier = z.uuid();

/**
 * HTTP surface for submission attempts.
 *
 * There is no route that accepts a client-supplied receipt time, a client clock
 * or an upload start instant: a student upload takes the assignment identifier
 * and a file, and the server records the instant at which the complete body was
 * stored. Read routes return the *derived* timeliness and the deterministic
 * selection, never a stored "timely" flag.
 *
 * Bytes are deliberately not served here. An attempt's content is read only
 * through the authorized private-file download route, which re-checks a clean
 * verdict for the exact stored digest on every request.
 */
@Controller('submissions')
export class SubmissionController {
  constructor(
    @Inject(SubmissionService)
    private readonly submissions: SubmissionService,
  ) {}

  /** The caller's own attempt history with their own effective deadlines. */
  @Get()
  mine(@Req() request: Request, @Query() query: unknown) {
    const parsed = submissionQuerySchema.safeParse(query ?? {});
    if (!parsed.success) throw new BadRequestException();
    return this.submissions.mine(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  /**
   * Authorized staff inspection for one offering. Separate from the student view
   * because it requires a live `marking.read` grant *and* a live teaching duty,
   * never the student's own enrollment.
   */
  @Get('marking')
  marking(@Req() request: Request, @Query() query: unknown) {
    const parsed = staffInspectionQuerySchema.safeParse(query ?? {});
    if (!parsed.success) throw new BadRequestException();
    return this.submissions.marking(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  /** One assignment's history for the student who owns it. */
  @Get(':assignmentId')
  detail(@Req() request: Request, @Param('assignmentId') assignmentId: string) {
    if (!identifier.safeParse(assignmentId).success)
      throw new BadRequestException();
    return this.submissions.detail(
      request.session.authenticatedMfa!,
      assignmentId,
    );
  }

  @Post()
  async submit(@Req() request: Request) {
    const resolver = privateFilesGuard();
    const received = await receiveUpload(
      request,
      privateFilesRoot(resolver),
      assignmentUploadFields,
    );
    return this.submissions.receive(
      request.session.authenticatedMfa!,
      {
        assignmentId: received.fields.assignmentId,
        originalFilename: received.fields.filename,
        storageKey: received.stored.storageKey,
        byteSize: received.stored.byteSize,
        contentSha256: received.stored.contentSha256,
      },
      resolver,
    );
  }
}
