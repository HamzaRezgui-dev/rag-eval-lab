import { describe, expect, it } from 'vitest';
import { paths } from './api';
import { resolveUpstream } from './proxy-rules';

/**
 * Negative cases of the eval lab allowlist (EXP-6, M3 test pass) that proxy-rules.test.ts
 * does not pin: number formats the API would coerce (leading zeros, signs, exponents,
 * whitespace), encoded separators and control characters, and the URL-only `missed=all`
 * value of the failure explorer, which must never reach the API.
 */
const RUN = '0b6f3c4e-1d2a-4f5b-9c8d-7e6f5a4b3c2d';
const RUN2 = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const RESULTS = `/api/runs/${RUN}/results`;

const status = (path: string, search = '') => {
  const r = resolveUpstream('GET', path, search);
  return r.ok ? 200 : r.status;
};

describe('eval lab query values: one canonical spelling only', () => {
  it.each([
    ['?k=05'],
    ['?k=%2B5'],
    ['?k=5.0'],
    ['?k=1e1'],
    ['?k=%205'],
    ['?k=5%20'],
    ['?k=0x5'],
    ['?k=%EF%BC%95'], // fullwidth digit five
    ['?page=0500'],
    ['?page=-1'],
    ['?pageSize=050'],
    ['?pageSize=5%0A'],
    ['?missed=all'],
    ['?missed=One'],
    ['?missed='],
    ['?type=bridge%00'],
    ['?k=10&k=10'],
    ['?K=10'],
  ])('results%s -> 400', (search) => {
    expect(status(RESULTS, search)).toBe(400);
  });

  it.each([
    [`?ids=${RUN},${RUN2}%0A`],
    [`?ids=${RUN}%20,${RUN2}`],
    [`?ids=${RUN};${RUN2}`],
    [`?ids=${RUN}%3B${RUN2}`],
    [`?ids=${RUN},${RUN2.toUpperCase()}`],
    [`?ids=`],
    [`?ids=,`],
    [`?ids=${RUN},`],
    [`?ids=${RUN},${RUN2}&debug=1`],
    [`?a=${RUN}&b=${RUN2}`],
  ])('compare%s -> 400', (search) => {
    expect(status('/api/runs/compare', search)).toBe(400);
  });

  it('compare of a run with itself is allowed through (the API answers all zeros)', () => {
    expect(status('/api/runs/compare', `?ids=${RUN},${RUN}`)).toBe(200);
  });

  it.each(['?subset=dev2000%2Fsample500', '?subset=', '?subset=CI', '?subset=ci&kind=retrieval'])(
    'latest%s -> 400',
    (search) => {
      expect(status('/api/runs/latest', search)).toBe(400);
    },
  );
});

describe('eval lab paths: ids and segments', () => {
  it.each([
    `/api/runs/${RUN}%00`,
    `/api/runs/%20${RUN}`,
    `/api/runs/${RUN.slice(0, -1)}`,
    `/api/runs/${RUN}0`,
    `/api/runs/${RUN.replace(/-/g, '')}`,
    `/api/runs/{${RUN}}`,
    `/api/runs/${RUN}/results%2F`,
    `/api/runs/${RUN}/Results`,
    `/api/runs/${RUN}/results/${RUN2}`,
    `/api/runs/${RUN},${RUN2}`,
    '/api/runs/latest%2F',
    '/api/runs/Latest',
    '/api/runs/compare%3Fids',
    '/api/Runs',
    '/api/runs/',
  ])('%s -> 404', (path) => {
    expect(status(path)).toBe(404);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])('%s on every runs route -> refused', (m) => {
    for (const path of [
      '/api/runs',
      '/api/runs/latest',
      '/api/runs/compare',
      `/api/runs/${RUN}`,
      RESULTS,
    ]) {
      expect(resolveUpstream(m, path, '').ok).toBe(false);
    }
  });
});

describe('the client never builds a URL the proxy refuses', () => {
  it('results without a missed filter sends no missed parameter (never "all")', () => {
    const url = paths.results(RUN, { k: 10, page: 1, pageSize: 10 });
    expect(url).not.toContain('missed');
    const [p, q] = url.split('?');
    expect(status(p, `?${q}`)).toBe(200);
  });

  it('an empty-string filter is dropped, not sent as an empty value', () => {
    const url = paths.runs({ subset: '' as never, page: 2 });
    expect(url).toBe('/api/runs?page=2');
  });
});
