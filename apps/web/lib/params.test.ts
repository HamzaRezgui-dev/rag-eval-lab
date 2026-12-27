import { describe, expect, it } from 'vitest';
import {
  legacySearchUrl,
  DEFAULT_RESULTS_FILTERS,
  parseCompareIds,
  parseEvalPage,
  parseResultsPage,
  parseSearchPage,
  searchPageQuery,
  resultsPageQuery,
} from './params';

const A = '0b6f3c4e-1d2a-4f5b-9c8d-7e6f5a4b3c2d';
const B = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

describe('page params', () => {
  it('search: dense by default, only live configs, any k the api accepts', () => {
    expect(parseSearchPage({})).toEqual({ config: 'dense', k: 10 });
    expect(parseSearchPage({ config: 'fts', k: '20' })).toEqual({ config: 'fts', k: 20 });
    expect(parseSearchPage({ config: 'hybrid_rerank', k: '21' })).toEqual({
      config: 'dense',
      k: 10,
    });
    // Any k the api accepts (1..20), e.g. from a failure-explorer link at k 2.
    expect(parseSearchPage({ k: '2' }).k).toBe(2);
    expect(parseSearchPage({ k: '7' }).k).toBe(7);
    expect(parseSearchPage({ k: '0' }).k).toBe(10);
  });

  it('search URLs keep qid, config and k (defaults left out) and round-trip', () => {
    const qid = '5adde3a45542997545bbbdc2';
    expect(searchPageQuery(qid, 'fts', 5)).toBe(`qid=${qid}&config=fts&k=5`);
    expect(searchPageQuery(qid, 'dense', 10)).toBe(`qid=${qid}`);
    expect(searchPageQuery(null, 'dense', 2)).toBe('k=2');
    const sp = Object.fromEntries(new URLSearchParams(searchPageQuery(qid, 'hybrid', 1)));
    expect(parseSearchPage(sp)).toEqual({ config: 'hybrid', k: 1 });
  });

  it('links from when search lived at / go to /search; a plain / stays home', () => {
    const qid = '5adde3a45542997545bbbdc2';
    expect(legacySearchUrl({})).toBeNull();
    expect(legacySearchUrl({ utm_source: 'cv' })).toBeNull();
    expect(legacySearchUrl({ qid })).toBe(`/search?qid=${qid}`);
    expect(legacySearchUrl({ qid, config: 'fts', k: '5' })).toBe(
      `/search?qid=${qid}&config=fts&k=5`,
    );
    expect(legacySearchUrl({ config: 'hybrid' })).toBe('/search?config=hybrid');
    // Nothing from the URL is passed on unchecked.
    expect(legacySearchUrl({ qid: '//evil.example', config: 'x', k: '99' })).toBe('/search');
  });

  it('eval: dev2000 and both_hit@10 by default, unknown values fall back', () => {
    expect(parseEvalPage({})).toEqual({ subset: 'dev2000', metric: 'both_hit@10' });
    expect(parseEvalPage({ subset: 'full', metric: 'mrr' })).toEqual({
      subset: 'full',
      metric: 'mrr',
    });
    expect(parseEvalPage({ subset: 'x', metric: 'drop table' })).toEqual({
      subset: 'dev2000',
      metric: 'both_hit@10',
    });
  });

  it('compare: exactly two UUIDs, lowercased', () => {
    expect(parseCompareIds({ ids: `${A},${B}` })).toEqual([A, B]);
    expect(parseCompareIds({ ids: `${A.toUpperCase()},${B}` })).toEqual([A, B]);
    expect(parseCompareIds({ ids: A })).toBeNull();
    expect(parseCompareIds({ ids: `${A},${B},${A}` })).toBeNull();
    expect(parseCompareIds({ ids: `${A},nope` })).toBeNull();
    expect(parseCompareIds({})).toBeNull();
  });

  it('results: defaults, bounds, and a round trip through the URL', () => {
    expect(parseResultsPage({})).toEqual(DEFAULT_RESULTS_FILTERS);
    expect(parseResultsPage({ k: '21', page: '0', type: 'x', missed: 'x' })).toEqual(
      DEFAULT_RESULTS_FILTERS,
    );
    expect(parseResultsPage({ missed: 'all' }).missed).toBe('');
    const f = { type: 'bridge' as const, missed: 'both' as const, k: 5, page: 3 };
    const sp = Object.fromEntries(new URLSearchParams(resultsPageQuery(f)));
    expect(parseResultsPage(sp)).toEqual(f);
    const all = { ...DEFAULT_RESULTS_FILTERS, missed: '' as const };
    expect(
      parseResultsPage(Object.fromEntries(new URLSearchParams(resultsPageQuery(all)))),
    ).toEqual(all);
  });
});
