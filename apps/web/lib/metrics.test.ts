import { describe, expect, it } from 'vitest';
import { runDense, runFts, runHybrid, runRerank } from '@/test/fixtures';
import {
  compareMetricNames,
  fmtDelta,
  fmtMetric,
  liveSearchConfig,
  metricLabel,
  runLabel,
  scoreKind,
  shortVersion,
} from './metrics';

describe('metric presentation', () => {
  it('labels metric names', () => {
    expect(metricLabel('both_hit@10')).toBe('both-hit@10');
    expect(metricLabel('mrr')).toBe('MRR');
    expect(metricLabel('ndcg@10')).toBe('nDCG@10');
    expect(metricLabel('recall@k')).toBe('recall@k');
  });

  it('orders n, both_hit, recall, hit, mrr, ndcg, then by numeric k', () => {
    const names = [
      'mrr',
      'hit@10',
      'recall@2',
      'both_hit@20',
      'n',
      'ndcg@10',
      'both_hit@5',
      'recall@10',
    ];
    expect([...names].sort(compareMetricNames)).toEqual([
      'n',
      'both_hit@5',
      'both_hit@20',
      'recall@2',
      'recall@10',
      'hit@10',
      'mrr',
      'ndcg@10',
    ]);
  });

  it('formats values and signed deltas without inventing numbers', () => {
    expect(fmtMetric(0.73104)).toBe('0.731');
    expect(fmtMetric(null)).toBe('-');
    expect(fmtMetric(undefined)).toBe('-');
    expect(fmtDelta(0.15)).toBe('+0.150');
    expect(fmtDelta(-0.15)).toBe('−0.150');
    expect(fmtDelta(-0.0001)).toBe('0.000');
    expect(fmtDelta(null)).toBe('-');
  });
});

describe('run labels and live mapping', () => {
  it('names a run by config, search mode and rerank depth', () => {
    expect(runLabel(runDense)).toEqual({ name: 'dense:bge', detail: 'HNSW' });
    expect(runLabel(runRerank)).toEqual({ name: 'hybrid_rerank', detail: 'HNSW, top 20 reranked' });
    expect(runLabel(runFts)).toEqual({ name: 'fts', detail: 'full-text' });
  });

  it('maps live runs to the search config that serves them; offline runs to none', () => {
    expect(liveSearchConfig(runDense)).toBe('dense');
    expect(liveSearchConfig(runHybrid)).toBe('hybrid');
    expect(liveSearchConfig(runFts)).toBe('fts');
    expect(liveSearchConfig(runRerank)).toBeNull();
    expect(liveSearchConfig({ configName: 'dense:granite', liveAvailable: true })).toBeNull();
  });

  it('says what a score means per config', () => {
    expect(scoreKind('fts')).toBe('ts_rank_cd');
    expect(scoreKind('dense')).toBe('cosine');
    expect(scoreKind('hybrid')).toBe('RRF score');
    expect(scoreKind(runRerank.config)).toBe('reranker score');
    expect(scoreKind(runDense.config)).toBe('cosine');
  });
});

describe('shortVersion', () => {
  it('shortens full SHAs only', () => {
    expect(shortVersion('a0ff69f3d090a261af092945660c90be1258a037')).toBe('a0ff69f3d090');
    expect(shortVersion('a0ff69f3d090a261af092945660c90be1258a037-dirty')).toBe(
      'a0ff69f3d090-dirty',
    );
    expect(shortVersion('v0.3-2-gabc1234')).toBe('v0.3-2-gabc1234');
  });
});
