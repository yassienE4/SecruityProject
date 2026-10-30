import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { notificationStatusQuerySchema } from './notification-policy';
import { NotificationStatusService } from './notification-status.service';

/**
 * Sanitized delivery status for the responsible operator. Read-only: there is
 * no route that sends, retries, resends or reveals a recipient or a secret.
 */
@Controller('security/notifications')
export class NotificationStatusController {
  constructor(
    @Inject(NotificationStatusService)
    private readonly notifications: NotificationStatusService,
  ) {}

  @Get()
  list(@Req() request: Request, @Query() query: unknown) {
    const parsed = notificationStatusQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException();
    return this.notifications.list(
      request.session.authenticatedMfa!,
      parsed.data,
    );
  }
}
