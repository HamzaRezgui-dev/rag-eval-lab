import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import type { Response } from 'express';
import { ApiError } from './errors';

const BY_STATUS: Record<number, [string, string]> = {
  400: ['invalid_request', 'Request validation failed.'],
  404: ['not_found', 'Not found.'],
  405: ['method_not_allowed', 'Method not allowed.'],
  413: ['payload_too_large', 'Request body too large.'],
  415: ['unsupported_media_type', 'Content-Type must be application/json.'],
  429: ['rate_limited', 'Too many requests, retry later.'],
};

function statusOf(exception: unknown): number {
  if (exception instanceof HttpException) return exception.getStatus();
  // body-parser errors (malformed JSON, too large) carry an http status
  const s =
    (exception as { status?: unknown; statusCode?: unknown })?.status ??
    (exception as { statusCode?: unknown })?.statusCode;
  return typeof s === 'number' && s >= 400 && s < 600 ? s : 500;
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exceptions');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const status = statusOf(exception);
    let code: string;
    let message: string;
    if (exception instanceof ApiError) {
      code = exception.code;
      message = (exception.getResponse() as { message: string }).message;
      if (exception.retryAfterS !== undefined) {
        res.setHeader('Retry-After', String(exception.retryAfterS));
      }
    } else if (exception instanceof ThrottlerException || status === 429) {
      [code, message] = BY_STATUS[429];
    } else if (BY_STATUS[status]) {
      [code, message] = BY_STATUS[status];
    } else if (status >= 500) {
      code = 'internal_error';
      message = 'Internal error.';
      // Type only: messages may contain SQL or input.
      this.logger.error({ event: 'unhandled_error', type: (exception as Error)?.name });
    } else {
      code = 'error';
      message = 'Request failed.';
    }
    if (!res.headersSent) {
      res.status(status).json({ code, message });
    }
  }
}
