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
import { MaterialService } from './material.service';
import { offeringUploadFields, receiveUpload } from './private-file-upload';
import { maxMultipartRequestBytes } from './private-file-policy';
import { privateFilesGuard, privateFilesRoot } from './private-file-store';
import {
  materialCreateSchema,
  materialIdSchema,
  materialListQuerySchema,
  materialManageQuerySchema,
  materialTransitionSchema,
  materialUpdateSchema,
  materialUploadQuerySchema,
} from './material-policy';

/**
 * HTTP surface for teaching materials.
 *
 * There is deliberately no static path, no storage-key route and no public URL.
 * Staff upload through the ordinary private-file intake, then bind a clean
 * receipt to a material and publish it as a separate reviewed step; readers list
 * and download only what is published, currently clean and currently authorized.
 */
@Controller('materials')
export class MaterialController {
  constructor(
    @Inject(MaterialService) private readonly materials: MaterialService,
  ) {}

  /** Reader listing: currently published, currently clean, currently authorized. */
  @Get()
  list(@Req() request: Request, @Query() query: unknown) {
    const parsed = materialListQuerySchema.safeParse(query ?? {});
    if (!parsed.success) throw new BadRequestException();
    return this.materials.list(request.session.authenticatedMfa!, parsed.data);
  }

  /** Author listing: drafts included, scoped to the caller's own offerings. */
  @Get('managed')
  managed(@Req() request: Request, @Query() query: unknown) {
    const parsed = materialManageQuerySchema.safeParse(query ?? {});
    if (!parsed.success) throw new BadRequestException();
    return this.materials.managed(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  /** The author's own upload receipts and their live scan state. */
  @Get('uploads')
  uploads(@Req() request: Request, @Query() query: unknown) {
    const parsed = materialUploadQuerySchema.safeParse(query ?? {});
    if (!parsed.success) throw new BadRequestException();
    return this.materials.uploads(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }

  @Get('limits')
  limits() {
    // The UI reads the documented bound rather than hard-coding a number that
    // could drift from the parser and the proxy.
    return {
      maxFileBytes: maxMultipartRequestBytes,
      maxPdfBytes: 20 * 1024 * 1024,
      accepted: 'application/pdf',
    };
  }

  /**
   * Staff upload of one PDF. This is the ordinary private-file intake: the same
   * multipart parser, the same bounded quarantine write, the same receipt and the
   * same worker scan. The only extra authority is that the uploader must hold a
   * current material action and a live teaching/content duty in the offering.
   */
  @Post('upload')
  async upload(@Req() request: Request) {
    const resolver = privateFilesGuard();
    const received = await receiveUpload(
      request,
      privateFilesRoot(resolver),
      offeringUploadFields,
    );
    return this.materials.upload(
      request.session.authenticatedMfa!,
      {
        offeringId: received.fields.offeringId,
        originalFilename: received.fields.filename,
        storageKey: received.stored.storageKey,
        byteSize: received.stored.byteSize,
        contentSha256: received.stored.contentSha256,
      },
      resolver,
    );
  }

  @Get(':id')
  detail(@Req() request: Request, @Param('id') id: string) {
    if (!materialIdSchema.safeParse(id).success)
      throw new BadRequestException();
    return this.materials.detail(request.session.authenticatedMfa!, id);
  }

  @Get(':id/download')
  async download(
    @Req() request: Request,
    @Param('id') id: string,
    @Res() response: Response,
  ) {
    if (!materialIdSchema.safeParse(id).success)
      throw new BadRequestException();
    const file = await this.materials.download(
      request.session.authenticatedMfa!,
      id,
      privateFilesGuard(),
    );
    // Safe attachment framing: a fixed ASCII fallback plus the RFC 5987 UTF-8
    // form, no inline rendering, no sniffing, and no archive/convert step.
    const ascii = file.filename.replace(/[^A-Za-z0-9._ -]/g, '_');
    response.set('Content-Type', 'application/pdf');
    response.set('X-Content-Type-Options', 'nosniff');
    response.set('Content-Security-Policy', "default-src 'none'; sandbox");
    response.set('Cache-Control', 'private, no-store');
    response.set(
      'Content-Disposition',
      `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
    );
    response.set('Content-Length', String(file.bytes.byteLength));
    response.status(200).send(file.bytes);
  }

  @Post()
  create(@Req() request: Request, @Body() body: unknown) {
    const parsed = materialCreateSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.materials.create(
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
    const parsed = materialUpdateSchema.safeParse(body);
    if (!materialIdSchema.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.materials.update(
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
    const parsed = materialTransitionSchema.safeParse(body);
    if (!materialIdSchema.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.materials.publish(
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
    const parsed = materialTransitionSchema.safeParse(body);
    if (!materialIdSchema.safeParse(id).success || !parsed.success)
      throw new BadRequestException();
    return this.materials.retire(
      request.session.authenticatedMfa!,
      id,
      parsed.data,
    );
  }
}
