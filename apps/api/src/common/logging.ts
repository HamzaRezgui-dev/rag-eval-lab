import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Params } from 'nestjs-pino';
import { CLIENT_IP_HEADER, clientKey } from './client-ip';
import { requestIdOf } from './request-id';

// Client key hashed with a salt that rotates every UTC day (CFG-5): enough to see
// "one source did this" today, not linkable across days. The raw IP is never logged.
let saltDay = '';
let salt = randomBytes(16);

export function hashedClient(key: string, now = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  if (day !== saltDay) {
    saltDay = day;
    salt = randomBytes(16);
  }
  return createHash('sha256').update(salt).update(key).digest('hex').slice(0, 16);
}

export const loggerParams: Params = {
  pinoHttp: {
    level: process.env.LOG_LEVEL ?? 'info',
    genReqId: (req: IncomingMessage) => requestIdOf(req),
    customProps: (req: IncomingMessage) => ({
      client: hashedClient(clientKey(req.headers[CLIENT_IP_HEADER])),
    }),
    // Method, path and status only. No bodies, no headers, no query text (PRIV-1).
    serializers: {
      req: (req: { id: string; method: string; url: string }) => ({
        id: req.id,
        method: req.method,
        path: req.url.split('?')[0],
      }),
      res: (res: ServerResponse) => ({ statusCode: res.statusCode }),
    },
    customSuccessMessage: () => 'request',
    customErrorMessage: () => 'request',
    autoLogging: { ignore: (req: IncomingMessage) => req.url?.startsWith('/health') ?? false },
  },
};
