import {
  BadRequestException,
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
import { PrivateFileService } from './private-file.service';
import { receiveUpload, offeringUploadFields } from './private-file-upload';
import {
  listQuerySchema,
  maxMultipartRequestBytes,
  privateFileIdSchema,
} from './private-file-policy';
import { privateFilesGuard, privateFilesRoot } from './private-file-store';

/**
 * HTTP surface for private uploads.
 *
 * There is deliberately no static path, no direct storage-key route and no
 * public URL: every operation is scoped to the session, and the download is a
 * backend `attachment` response built from a re-authorized clean receipt.
 */
@Controller('private-files')
export class PrivateFileController {
  constructor(
    @Inject(PrivateFileService) private readonly files: PrivateFileService,
  ) {}

  @Get()
  list(@Req() request: Request, @Query() query: unknown) {
    const parsed = listQuerySchema.safeParse(query ?? {});
    if (!parsed.success) throw new BadRequestException();
    return this.files.list(request.session.authenticatedMfa!, parsed.data);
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

  @Post()
  async upload(@Req() request: Request) {
    const resolver = privateFilesGuard();
    const received = await receiveUpload(
      request,
      privateFilesRoot(resolver),
      offeringUploadFields,
    );
    return this.files.receive(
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
    if (!privateFileIdSchema.safeParse(id).success)
      throw new BadRequestException();
    return this.files.detail(request.session.authenticatedMfa!, id);
  }

  @Get(':id/download')
  async download(
    @Req() request: Request,
    @Param('id') id: string,
    @Res() response: Response,
  ) {
    if (!privateFileIdSchema.safeParse(id).success)
      throw new BadRequestException();
    const file = await this.files.download(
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
}
