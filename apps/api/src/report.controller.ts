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
import {
  reportAssignmentQuerySchema,
  reportExportCreateSchema,
  reportExportIdSchema,
  reportNoQuerySchema,
  reportRosterQuerySchema,
} from './report-policy';
import { ReportService } from './report.service';

/**
 * HTTP surface for the approved report views and the one supported export.
 *
 * There is no generic export route. Each view is a named endpoint backed by its
 * own reviewed catalog action, and the export is a separate action again, so a
 * caller cannot turn "can count" into "can list", or "can list" into "can
 * download a file". No body names a scope, a column list, a format, a filter or a
 * sort order: the assignment is the only thing a caller chooses, and everything
 * else is derived from the session, the catalog and the database.
 */
@Controller('reports')
export class ReportController {
  constructor(@Inject(ReportService) private readonly reports: ReportService) {}

  /**
   * The report catalogue: which assignments this session may report on, and
   * which of the reviewed actions it actually holds. The flags come from the same
   * predicate the routes use, so the surface never offers a view that would be
   * refused.
   */
  @Get()
  catalogue(@Req() request: Request, @Query() query: unknown) {
    const parsed = reportAssignmentQuerySchema.safeParse(query ?? {});
    if (!parsed.success) throw new BadRequestException();
    return this.reports.catalogue(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  /** Counted oversight of one assignment. Returns no identity and no mark. */
  @Get('aggregate/:assignmentId')
  aggregate(
    @Req() request: Request,
    @Param('assignmentId') assignmentId: string,
    @Query() query: unknown,
  ) {
    if (
      !reportExportIdSchema.safeParse(assignmentId).success ||
      !reportNoQuerySchema.safeParse(query ?? {}).success
    )
      throw new BadRequestException();
    return this.reports.aggregate(
      request.session.authenticatedMfa!,
      assignmentId,
    );
  }

  /** The named assessment report for one assignment. */
  @Get('assessment')
  assessment(@Req() request: Request, @Query() query: unknown) {
    const parsed = reportRosterQuerySchema.safeParse(query ?? {});
    if (!parsed.success) throw new BadRequestException();
    return this.reports.rosterReport(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  /**
   * Generate one export. This is a `POST` because it creates a durable,
   * auditable record; the download is a separate `GET` with its own fresh
   * authorization, so holding a link is never the same as holding authority.
   */
  @Post('exports')
  createExport(
    @Req() request: Request,
    @Body() body: unknown,
    @Query() query: unknown,
  ) {
    const parsed = reportExportCreateSchema.safeParse(body);
    if (!parsed.success || !reportNoQuerySchema.safeParse(query ?? {}).success)
      throw new BadRequestException();
    return this.reports.requestExport(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  @Get('exports/:exportId/download')
  async download(
    @Req() request: Request,
    @Param('exportId') exportId: string,
    @Query() query: unknown,
    @Res() response: Response,
  ) {
    if (
      !reportExportIdSchema.safeParse(exportId).success ||
      !reportNoQuerySchema.safeParse(query ?? {}).success
    )
      throw new BadRequestException();
    const artifact = await this.reports.download(
      request.session.authenticatedMfa!,
      exportId,
    );
    // Safe attachment framing: a server-generated ASCII name, no inline
    // rendering, no sniffing, and private/no-store so a shared cache cannot keep
    // one actor's roster.
    response.set('Content-Type', 'text/csv; charset=utf-8');
    response.set('X-Content-Type-Options', 'nosniff');
    response.set('Content-Security-Policy', "default-src 'none'; sandbox");
    response.set('Cache-Control', 'private, no-store');
    response.set(
      'Content-Disposition',
      `attachment; filename="${artifact.filename}"`,
    );
    response.set('Content-Length', String(artifact.bytes.byteLength));
    response.status(200).send(artifact.bytes);
  }
}
