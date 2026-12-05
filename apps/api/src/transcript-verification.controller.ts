import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpException,
  Inject,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { transcriptVerificationKeys } from './transcript-signature';
import { TranscriptVerificationService } from './transcript-verification.service';

export const transcriptVerifySchema = z
  .object({ digest: z.string().regex(/^[0-9a-f]{64}$/) })
  .strict();

/**
 * A small per-address budget for the anonymous check. A SHA-256 digest cannot
 * be guessed, so this bounds cost rather than secrecy: 30 checks a minute.
 */
const window = 60_000;
const budget = 30;
const recent = new Map<string, number[]>();
function withinBudget(address: string, now = Date.now()) {
  const hits = (recent.get(address) ?? []).filter((at) => now - at < window);
  if (hits.length >= budget) {
    recent.set(address, hits);
    return false;
  }
  hits.push(now);
  recent.set(address, hits);
  if (recent.size > 10_000) recent.clear();
  return true;
}

@Controller('transcripts')
export class TranscriptVerificationController {
  constructor(
    @Inject(TranscriptVerificationService)
    private readonly verification: TranscriptVerificationService,
  ) {}

  /** Public halves of every signing key version, for offline checks. */
  @Get('verification-keys')
  keys() {
    return { keys: transcriptVerificationKeys() };
  }

  @Post('verify')
  async verify(@Req() request: Request, @Body() body: unknown) {
    const parsed = transcriptVerifySchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    if (!withinBudget(request.ip ?? 'unknown'))
      throw new HttpException({ status: 'rate-limited' }, 429);
    return this.verification.verify(parsed.data.digest);
  }
}
