import { ApiError } from '../common/errors';
import { loadConfig } from '../config';
import { MlClient, toSearchResponse, type FetchFn } from './ml.client';

const config = { ...loadConfig({}), mlUrl: 'http://ml:8000', mlTimeoutMs: 500 };
const body = {
  config: 'fts',
  k: 1,
  results: [
    {
      chunkId: 7,
      rank: 1,
      score: 0.5,
      title: 'T',
      text: 'x',
      sentences: ['x'],
      gold: { isGold: true, sentIds: [0] },
      extra: 'dropped',
    },
  ],
  timingsMs: { fts: 1, total: 2, bogus: 'no' },
  license: { spdx: 'CC-BY-SA-4.0', attribution: 'a' },
  internal: 'dropped',
};

function json(status: number, payload: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const req = { query: 'q', config: 'fts' as const, k: 1 };

describe('MlClient', () => {
  it('maps a successful response, copying known fields only', async () => {
    const fetchFn = jest.fn<ReturnType<FetchFn>, Parameters<FetchFn>>(() =>
      Promise.resolve(json(200, body)),
    );
    const out = await new MlClient(config, fetchFn).retrieve(req, 'rid-1');
    expect(out.results[0]).toEqual({
      chunkId: 7,
      rank: 1,
      score: 0.5,
      title: 'T',
      text: 'x',
      sentences: ['x'],
      gold: { isGold: true, sentIds: [0] },
    });
    expect(out.timingsMs).toEqual({ fts: 1, total: 2 });
    expect(out).not.toHaveProperty('internal');
    const init = fetchFn.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)['x-request-id']).toBe('rid-1');
  });

  it('maps ml 503 to busy with its Retry-After', async () => {
    const fetchFn: FetchFn = () =>
      Promise.resolve(json(503, { code: 'busy' }, { 'retry-after': '3' }));
    await expect(new MlClient(config, fetchFn).retrieve(req, 'r')).rejects.toMatchObject({
      code: 'busy',
      retryAfterS: 3,
    });
  });

  it('passes known 422 codes through and hides others', async () => {
    const mk =
      (code: string): FetchFn =>
      () =>
        Promise.resolve(json(422, { code }));
    await expect(
      new MlClient(config, mk('query_too_long')).retrieve(req, 'r'),
    ).rejects.toMatchObject({ code: 'query_too_long' });
    await expect(
      new MlClient(config, mk('invalid_request')).retrieve(req, 'r'),
    ).rejects.toMatchObject({ code: 'retrieval_unavailable' });
  });

  it('retries once on connection refused, then gives up with 503', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ECONNREFUSED' },
    });
    const fetchFn = jest.fn<ReturnType<FetchFn>, Parameters<FetchFn>>(() =>
      Promise.reject(refused),
    );
    const err = await new MlClient(config, fetchFn).retrieve(req, 'r').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: 'retrieval_unavailable', retryAfterS: 5 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('does not retry on timeouts', async () => {
    const fetchFn = jest.fn<ReturnType<FetchFn>, Parameters<FetchFn>>(() =>
      Promise.reject(new DOMException('timeout', 'TimeoutError')),
    );
    await expect(new MlClient(config, fetchFn).retrieve(req, 'r')).rejects.toMatchObject({
      code: 'retrieval_unavailable',
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed upstream bodies', () => {
    expect(() => toSearchResponse({ results: 'nope' })).toThrow();
  });
});
