import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { Request } from 'express';
import { CLIENT_IP_HEADER, UNKNOWN_CLIENT, clientKey } from './client-ip';

export function requestClientKey(req: Pick<Request, 'headers'>): string {
  return clientKey(req.headers[CLIENT_IP_HEADER]);
}

export function isUnknownClient(context: ExecutionContext): boolean {
  return requestClientKey(context.switchToHttp().getRequest<Request>()) === UNKNOWN_CLIENT;
}

/** Throttler keyed on X-Client-IP only (never X-Forwarded-For, never the socket). */
@Injectable()
export class ClientIpThrottlerGuard extends ThrottlerGuard {
  protected override getTracker(req: Record<string, unknown>): Promise<string> {
    return Promise.resolve(requestClientKey(req as unknown as Request));
  }
}
