import { describe, expect, it } from 'vitest';
import {
  MIN_DROP,
  chartK,
  exactDense,
  fmtShare,
  keywordHurts,
  meaningWins,
  methodRuns,
  type MethodId,
} from './methods';
import type { RunSummary } from './types';

const NAMES: Record<MethodId, string> = { dense: 'dense:bge', hybrid: 'hybrid', fts: 'fts' };

/** A run with the given both-hit values at k = 2, 5, 10, 20. Test data, not measurements. */
function run(m: MethodId, hits: number[], searchMode: RunSummary['searchMode'] = 'hnsw') {
  const overall = Object.fromEntries([2, 5, 10, 20].map((k, i) => [`both_hit@${k}`, hits[i]]));
  return {
    id: `${m}-${searchMode}`,
    configName: NAMES[m],
    searchMode,
    corpusSize: 100,
    nQuestions: 20,
    createdAt: '2026-12-06T10:00:00.000Z',
    metrics: { overall },
  } as unknown as RunSummary;
}

const dense = run('dense', [0.4, 0.6, 0.7, 0.8]);
const hybrid = run('hybrid', [0.1, 0.3, 0.6, 0.7]);
const fts = run('fts', [0.0, 0.1, 0.2, 0.3], 'fts');

describe('methodRuns', () => {
  it('prefers the served HNSW run over the exact reference, whatever the order', () => {
    const exact = run('dense', [0.5, 0.6, 0.7, 0.8], 'exact');
    expect(methodRuns([exact, dense, fts]).dense).toBe(dense);
    expect(methodRuns([dense, exact]).dense).toBe(dense);
    expect(exactDense([exact, dense])).toBe(exact);
  });

  it('takes the newest run when a changed config left an older one, whatever the order', () => {
    const later = { createdAt: '2026-12-20T10:00:00.000Z', configHash: 'new' };
    const newer = { ...run('dense', [0.1, 0.2, 0.3, 0.4]), ...later };
    expect(methodRuns([dense, newer]).dense).toBe(newer);
    expect(methodRuns([newer, dense]).dense).toBe(newer);
    const exact = run('dense', [0.5, 0.6, 0.7, 0.8], 'exact');
    const newerExact = { ...exact, ...later };
    // Newer, but the exact reference still does not replace the served mode.
    expect(methodRuns([newerExact, dense]).dense).toBe(dense);
    expect(exactDense([exact, dense, newerExact])).toBe(newerExact);
    expect(exactDense([newerExact, dense, exact])).toBe(newerExact);
  });

  it('falls back to exact when it is the only one, and then has no second point', () => {
    const exact = run('dense', [0.5, 0.6, 0.7, 0.8], 'exact');
    expect(methodRuns([exact]).dense).toBe(exact);
    expect(exactDense([exact])).toBeNull();
    expect(methodRuns([exact]).fts).toBeUndefined();
  });

  it('ignores the offline-only configs', () => {
    const granite = { ...dense, configName: 'dense:granite' };
    expect(methodRuns([granite])).toEqual({});
  });
});

describe('claims made in headlines', () => {
  it('meaning wins only when dense leads at every cutoff', () => {
    expect(meaningWins({ dense, hybrid, fts })).toBe(true);
    const late = run('hybrid', [0.1, 0.3, 0.6, 0.81]);
    expect(meaningWins({ dense, hybrid: late, fts })).toBe(false);
    const tie = run('hybrid', [0.1, 0.3, 0.6, 0.8]);
    expect(meaningWins({ dense, hybrid: tie, fts })).toBe(false);
  });

  it('claims nothing when a method is missing', () => {
    expect(meaningWins({ dense, fts })).toBe(false);
    expect(keywordHurts({ dense, fts })).toBe(false);
  });

  it.each([{ corpusSize: 101 }, { nQuestions: 21 }])(
    'claims nothing across runs that differ in %o',
    (other) => {
      for (const m of [
        { dense: { ...dense, ...other }, hybrid, fts },
        { dense, hybrid: { ...hybrid, ...other }, fts },
        { dense, hybrid, fts: { ...fts, ...other } },
      ]) {
        expect(meaningWins(m)).toBe(false);
        expect(keywordHurts(m)).toBe(false);
      }
    },
  );

  it('keyword search hurts only when hybrid is clearly below dense at 10', () => {
    expect(keywordHurts({ dense, hybrid, fts })).toBe(true);
    const at10 = (v: number) => ({ dense, hybrid: run('hybrid', [0, 0, v, 0.9]), fts });
    expect(keywordHurts(at10(0.7))).toBe(false);
    expect(keywordHurts(at10(0.8))).toBe(false);
    expect(keywordHurts(at10(0.7 - MIN_DROP / 2))).toBe(false);
  });
});

describe('formatting', () => {
  it.each([
    [0.5815, '58.2%'],
    [0.7375, '73.8%'],
    [0.731, '73.1%'],
    [0, '0.0%'],
    [1, '100.0%'],
    [undefined, '-'],
    [Number.NaN, '-'],
  ])('fmtShare(%s) is %s', (v, text) => expect(fmtShare(v)).toBe(text));

  it('chartK reads the cutoff from the both-hit metrics only', () => {
    expect(chartK('both_hit@5')).toBe(5);
    expect(chartK('both_hit@1')).toBeNull();
    expect(chartK('recall@10')).toBeNull();
    expect(chartK('mrr')).toBeNull();
  });
});
