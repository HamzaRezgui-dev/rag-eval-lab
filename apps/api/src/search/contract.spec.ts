import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ApiError } from '../common/errors';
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
const ERRORS = load<{ passThrough422: string[]; retryable503: string[] }>('error_codes.json');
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

  it.each(ERRORS.passThrough422)(
    'passes the ml 422 code %s through to the client',
    async (code) => {
      const err = await new MlClient(config, respond(422, { code, message: 'x' }))
        .retrieve(req, 'r')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ code });
      expect((err as ApiError).getStatus()).toBe(422);
    },
  );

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

  // BUG (low): JS `\s` matches U+FEFF (BOM) but Python's `\s` does not, so the two
  // "same normalization" functions disagree. Harmless on the live path today (api
  // normalizes before ml), but the comment in common/text.ts claims parity.
  it.failing('BUG: U+FEFF is normalized the same way as in ml-serve', () => {
    const bom = String.fromCharCode(0xfeff);
    // ml-serve: normalize_query('who' + BOM + 'is') keeps the BOM (category Cf, not \s)
    expect(normalizeQuestion(`who${bom}is`)).toBe(`who${bom}is`);
  });

  // BUG (low): the DTO's 300-character rule uses validator.js isLength, which does not
  // count U+FE0E/U+FE0F variation selectors; ml-serve counts code points. A question of
  // 300 letters plus one variation selector passes api validation (400 expected) and is
  // then rejected by ml with 422 query_too_long.
  it.failing('BUG: the DTO rejects every question ml-serve would reject as too long', () => {
    const question = `${'a'.repeat(300)}️`; // 301 code points, 303 bytes
    const errors = validateSync(plainToInstance(SearchDto, { question, config: 'fts' }));
    expect(errors.length).toBeGreaterThan(0);
  });
});
