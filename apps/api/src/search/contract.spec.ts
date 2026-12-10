import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ApiError } from '../common/errors';
import { HOTPOTQA_LICENSE } from '../common/license';
import { normalizeQuestion } from '../common/text';
import { loadConfig } from '../config';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { MlClient, toSearchResponse, type FetchFn } from './ml.client';
import { SearchDto } from './search.dto';

/**
 * api side of the api <-> ml-serve contract. The fixtures are shared with ml-serve's
 * pytest suite (apps/ml/tests/unit/test_contract.py), so renaming a field on either
 * side breaks that side's tests.
 */
const CONTRACT = join(__dirname, '..', '..', '..', 'ml', 'tests', 'contract');
const load = <T>(name: string): T => JSON.parse(readFileSync(join(CONTRACT, name), 'utf8')) as T;

const RESPONSE = load<Record<string, unknown>>('retrieve_response.json');
const HYBRID = load<Record<string, unknown>>('retrieve_response_hybrid.json');
const ERRORS = load<{ passThrough422: string[]; retryable503: string[] }>('error_codes.json');
const SERVED = load<{
  answers: {
    state: string;
    status: number;
    code: string;
    retryAfter: string | null;
    permanent: boolean;
  }[];
}>('served_corpus_cases.json');
const NORMALIZATION = load<{ input: string; expected: string }[]>('normalization.json');

const config = { ...loadConfig({}), mlUrl: 'http://ml:8000', mlTimeoutMs: 500 };
const req = { query: 'q', config: 'fts' as const, k: 2 };
const respond =
  (status: number, payload: unknown, headers: Record<string, string> = {}): FetchFn =>
  () =>
    Promise.resolve(
      new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json', ...headers },
      }),
    );

describe('api <-> ml contract', () => {
  it('maps the ml response fixture without losing or renaming any field', () => {
    expect(toSearchResponse(RESPONSE)).toEqual(RESPONSE);
  });

  it('maps the hybrid response fixture (RRF scores, all five stage timings) unchanged', () => {
    expect(toSearchResponse(HYBRID)).toEqual(HYBRID);
    expect(Object.keys(toSearchResponse(HYBRID).timingsMs).sort()).toEqual(
      ['dense', 'embed', 'fts', 'fuse', 'total'].sort(),
    );
  });

  it('keeps the dense timing keys {embed, dense, total}', () => {
    const dense = { ...HYBRID, config: 'dense', timingsMs: { embed: 9.5, dense: 2.1, total: 12 } };
    expect(toSearchResponse(dense).timingsMs).toEqual({ embed: 9.5, dense: 2.1, total: 12 });
  });

  it('the license the api attaches to run results is the one ml-serve sends', () => {
    expect(HOTPOTQA_LICENSE).toEqual(RESPONSE.license);
    expect(HOTPOTQA_LICENSE).toEqual(HYBRID.license);
  });

  it('knows the M3 ml codes: not_ready is a retryable 503, config_unavailable a 422', () => {
    expect(ERRORS.retryable503).toContain('not_ready');
    expect(ERRORS.passThrough422).toContain('config_unavailable');
  });

  // Every state that stops a config from being served (ml's answers table): a permanent
  // one is a 422 passed through without Retry-After; a transient one is a 503 busy with
  // ml's Retry-After.
  it.each(SERVED.answers.map((a) => [a.state, a] as const))(
    'relays ml state %s as the answers table says',
    async (_state, a) => {
      const headers: Record<string, string> = a.retryAfter ? { 'retry-after': a.retryAfter } : {};
      const err = await new MlClient(
        config,
        respond(a.status, { code: a.code, message: 'x' }, headers),
      )
        .retrieve(req, 'r')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      const api = err as ApiError;
      expect(api.getStatus()).toBe(a.status);
      expect(api.code).toBe(a.status === 422 ? a.code : 'busy');
      expect(api.retryAfterS === undefined ? null : String(api.retryAfterS)).toBe(a.retryAfter);
      expect(a.permanent).toBe(a.status === 422);
    },
  );

  it.each(ERRORS.passThrough422)(
    'passes the ml 422 code %s through to the client',
    async (code) => {
      const err = await new MlClient(config, respond(422, { code, message: 'x' }))
        .retrieve(req, 'r')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ code });
      expect((err as ApiError).getStatus()).toBe(422);
      // A clear, fixed text per code, never ml's own message.
      const message = ((err as ApiError).getResponse() as { message: string }).message;
      expect(message).not.toBe('x');
      expect(message.length).toBeGreaterThan(10);
    },
  );

  it('an ml 422 invalid_request (e.g. a field ml no longer accepts, such as candidates) is an api bug, not the client: 503', async () => {
    const err = await new MlClient(config, respond(422, { code: 'invalid_request' }))
      .retrieve(req, 'r')
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'retrieval_unavailable' });
  });

  it.each(ERRORS.retryable503)('maps the ml 503 code %s to busy + Retry-After', async (code) => {
    await expect(
      new MlClient(config, respond(503, { code }, { 'retry-after': '5' })).retrieve(req, 'r'),
    ).rejects.toMatchObject({ code: 'busy', retryAfterS: 5 });
  });

  it.each(NORMALIZATION.map((c) => [JSON.stringify(c.input), c]))(
    'normalizes %s like ml-serve',
    (_name, c) => {
      expect(normalizeQuestion(c.input)).toBe(c.expected);
    },
  );

  // The DTO counts code points like ml-serve's len(): 300 letters plus one variation
  // selector is 301 and must be rejected by api, not later by ml (review N1).
  it('the DTO rejects every question ml-serve would reject as too long', () => {
    const question = `${'a'.repeat(300)}️`; // 301 code points, 303 bytes
    const errors = validateSync(plainToInstance(SearchDto, { question, config: 'fts' }));
    expect(errors.length).toBeGreaterThan(0);
  });
});
