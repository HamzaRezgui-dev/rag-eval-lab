import { HttpStatus } from '@nestjs/common';
import { ApiError } from '../common/errors';

// SQLSTATEs that mean "the database could not answer now", not "the request is wrong".
const QUERY_CANCELED = '57014'; // statement_timeout (2 s for api_ro, db/init/10-roles.sh)
const UNAVAILABLE = /^(08|53|57P)/; // connection, insufficient resources, shutdown

function sqlState(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  return typeof code === 'string' ? code : '';
}

function isConnectError(err: unknown): boolean {
  const code = sqlState(err);
  if (['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN'].includes(code)) {
    return true;
  }
  // node-postgres pool: connectionTimeoutMillis reached, or the server closed the socket.
  const msg = err instanceof Error ? err.message : '';
  return /timeout exceeded when trying to connect|Connection terminated/i.test(msg);
}

/** Maps transient database failures to a retryable 503 with a fixed body; anything else
 * (a bug, a schema mismatch) is rethrown and becomes a generic 500. Never forwards the
 * driver's message: it can contain SQL or parameter values (EXP-8). */
export function toDbError(err: unknown): unknown {
  if (err instanceof ApiError) return err;
  const code = sqlState(err);
  if (code === QUERY_CANCELED) {
    return new ApiError(
      HttpStatus.SERVICE_UNAVAILABLE,
      'db_timeout',
      'The database took too long to answer, retry shortly.',
      1,
    );
  }
  if ((code && UNAVAILABLE.test(code)) || isConnectError(err)) {
    return new ApiError(
      HttpStatus.SERVICE_UNAVAILABLE,
      'db_unavailable',
      'The database is unavailable, retry shortly.',
      5,
    );
  }
  return err;
}

export async function withDbErrors<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    throw toDbError(err);
  }
}
