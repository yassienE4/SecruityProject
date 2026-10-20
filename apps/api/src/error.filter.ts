import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
} from '@nestjs/common';
import type { Response } from 'express';
import { logger } from './logger';

@Catch()
export class SafeErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    const status =
      exception instanceof HttpException ? exception.getStatus() : 500;
    if (status >= 500) logger.error({ event: 'request.failed', status });
    response
      .status(status)
      .json({ status: status >= 500 ? 'unavailable' : 'request-rejected' });
  }
}
