import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, paths } from './api';

afterEach(() => vi.unstubAllGlobals());

describe('api client', () => {
  it('builds URLs without empty parameters', () => {
    expect(paths.latestRuns()).toBe('/api/runs/latest');
    expect(paths.results('id', { k: 10 })).toBe('/api/runs/id/results?k=10');
    expect(paths.questions({ random: true })).toBe('/api/questions?random=true');
  });

  it('turns an error response into an ApiError with a UI message and Retry-After', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          { code: 'busy', message: 'upstream text' },
          { status: 503, headers: { 'retry-after': '5' } },
        ),
      ),
    );
    const err = await api.latestRuns('dev2000').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 503, code: 'busy', retryAfter: '5', retryable: true });
    expect((err as Error).message).not.toContain('upstream text');
  });

  it('maps a network failure to a retryable error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('fetch failed'))),
    );
    const err = await api.run('x').catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 0, code: 'network', retryable: true });
  });

  it('a non-JSON error body still gives a status message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>', { status: 500 })),
    );
    const err = await api.run('x').catch((e: unknown) => e);
    expect(err).toMatchObject({
      status: 500,
      code: '',
      retryable: false,
      message: 'Request failed (500).',
    });
  });
});
