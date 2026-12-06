import { HttpStatus } from '@nestjs/common';
import { ApiError } from '../common/errors';
import { toDbError, withDbErrors } from './db-errors';

const pgError = (code: string, message = 'boom') => Object.assign(new Error(message), { code });

describe('toDbError', () => {
  it('statement_timeout -> 503 db_timeout, Retry-After 1', () => {
    expect(toDbError(pgError('57014'))).toMatchObject({ code: 'db_timeout', retryAfterS: 1 });
  });

  it.each([
    ['admin shutdown', pgError('57P01')],
    ['cannot connect now', pgError('57P03')],
    ['connection failure', pgError('08006')],
    ['too many connections', pgError('53300')],
    ['refused', pgError('ECONNREFUSED')],
    ['pool wait', new Error('timeout exceeded when trying to connect')],
    ['socket closed', new Error('Connection terminated unexpectedly')],
  ])('%s -> 503 db_unavailable, Retry-After 5', (_n, err) => {
    const out = toDbError(err);
    expect(out).toBeInstanceOf(ApiError);
    expect(out).toMatchObject({ code: 'db_unavailable', retryAfterS: 5 });
    expect((out as ApiError).getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
  });

  it.each([
    ['undefined column (a bug, not an outage)', pgError('42703')],
    ['permission denied', pgError('42501')],
    ['plain error', new Error('x')],
    ['non-error', 'x'],
  ])('%s is rethrown unchanged (becomes a generic 500)', (_n, err) => {
    expect(toDbError(err)).toBe(err);
  });

  it('passes an ApiError through untouched', () => {
    const e = new ApiError(HttpStatus.NOT_FOUND, 'not_found', 'Not found.');
    expect(toDbError(e)).toBe(e);
  });

  it('withDbErrors returns the value or throws the mapped error', async () => {
    await expect(withDbErrors(() => Promise.resolve(3))).resolves.toBe(3);
    await expect(withDbErrors(() => Promise.reject(pgError('57014')))).rejects.toMatchObject({
      code: 'db_timeout',
    });
  });
});
