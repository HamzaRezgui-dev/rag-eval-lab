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

  /** Clients without a usable X-Client-IP share ONE bucket across all routes (DOS-1):
   * the default key is per route, which would multiply the strict limit by the number
   * of routes. Known clients keep a per-route bucket. */
  protected override generateKey(context: ExecutionContext, suffix: string, name: string): string {
    if (suffix === UNKNOWN_CLIENT) return `${UNKNOWN_CLIENT}:${name}`;
    return super.generateKey(context, suffix, name);
  }
}
