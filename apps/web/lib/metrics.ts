import type { Group, LiveConfig, MetricGroup, RunSummary } from './types';

/**
 * Presentation helpers for stored eval metrics. Nothing here computes a metric: every
 * number shown in the UI comes from the API; these functions only pick, order and format.
 */

export const GROUPS: Group[] = ['overall', 'bridge', 'comparison'];

export const GROUP_LABEL: Record<Group, string> = {
  overall: 'Overall',
  bridge: 'Bridge',
  comparison: 'Comparison',
};

/** Metrics offered in the dashboard's metric picker, headline first. */
export const HEADLINE_METRICS = [
  'both_hit@10',
  'both_hit@2',
  'both_hit@5',
  'both_hit@20',
  'recall@10',
  'hit@10',
  'mrr',
  'ndcg@10',
] as const;

export const METRIC_HELP: Record<string, string> = {
  both_hit: 'both gold paragraphs are in the top k (what a multi-hop answer needs)',
  recall: 'share of the gold paragraphs found in the top k',
  hit: 'at least one gold paragraph is in the top k',
  mrr: 'mean reciprocal rank of the first gold paragraph',
  ndcg: 'rank-discounted gain of the gold paragraphs in the top 10',
};

const FAMILY_ORDER = ['n', 'both_hit', 'recall', 'hit', 'mrr', 'ndcg'];

function parse(name: string): { family: string; k: number } {
  const [family, k] = name.split('@');
  return { family, k: k === undefined ? 0 : Number(k) };
}

/** Human label: both_hit@10 -> "both-hit@10", mrr -> "MRR", ndcg@10 -> "nDCG@10". */
export function metricLabel(name: string): string {
  const [family, k] = name.split('@');
  const base =
    family === 'mrr'
      ? 'MRR'
      : family === 'ndcg'
        ? 'nDCG'
        : family === 'n'
          ? 'questions (n)'
          : family.replace(/_/g, '-');
  return k ? `${base}@${k}` : base;
}

/** Stable display order: n, both_hit, recall, hit, mrr, ndcg; then by k. */
export function compareMetricNames(a: string, b: string): number {
  const pa = parse(a);
  const pb = parse(b);
  const fa = FAMILY_ORDER.indexOf(pa.family);
  const fb = FAMILY_ORDER.indexOf(pb.family);
  const ra = fa === -1 ? FAMILY_ORDER.length : fa;
  const rb = fb === -1 ? FAMILY_ORDER.length : fb;
  if (ra !== rb) return ra - rb;
  if (pa.k !== pb.k) return pa.k - pb.k;
  return a.localeCompare(b);
}

export function fmtMetric(v: number | null | undefined): string {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(3) : '-';
}

/** Signed delta with a real minus sign, e.g. "+0.150", "−0.042", "0.000". */
export function fmtDelta(v: number | null | undefined, digits = 3): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '-';
  const s = Math.abs(v).toFixed(digits);
  if (Number(s) === 0) return (0).toFixed(digits);
  return `${v > 0 ? '+' : '−'}${s}`;
}

export function groupValue(
  metrics: RunSummary['metrics'],
  group: Group,
  metric: string,
): number | undefined {
  const g = metrics[group] as MetricGroup | undefined;
  const v = g?.[metric];
  return typeof v === 'number' ? v : undefined;
}

const MODE_LABEL: Record<string, string> = { fts: 'full-text', exact: 'exact', hnsw: 'HNSW' };

/** e.g. "dense:bge", detail "HNSW"; "hybrid_rerank", detail "HNSW, top 20 reranked". */
export function runLabel(run: Pick<RunSummary, 'configName' | 'config' | 'searchMode'>): {
  name: string;
  detail: string;
} {
  const parts = [MODE_LABEL[run.searchMode] ?? run.searchMode];
  const topN = run.config.rerank?.top_n;
  if (typeof topN === 'number') parts.push(`top ${topN} reranked`);
  return { name: run.configName, detail: parts.join(', ') };
}

/** The live search config that serves the same retrieval as this run, if any. */
export function liveSearchConfig(
  run: Pick<RunSummary, 'configName' | 'liveAvailable'>,
): LiveConfig | null {
  if (!run.liveAvailable) return null;
  switch (run.configName) {
    case 'fts':
      return 'fts';
    case 'dense:bge':
      return 'dense';
    case 'hybrid':
      return 'hybrid';
    default:
      return null;
  }
}

/** What a run's or search's score means. Scores are not comparable across configs. */
export function scoreKind(config: { retriever?: string; rerank?: unknown } | string): string {
  const retriever = typeof config === 'string' ? config : (config.retriever ?? '');
  if (typeof config !== 'string' && config.rerank) return 'reranker score';
  if (retriever === 'fts') return 'ts_rank_cd';
  if (retriever === 'dense' || retriever.startsWith('dense')) return 'cosine';
  if (retriever === 'hybrid') return 'RRF score';
  return 'score';
}

export function fmtDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toISOString().slice(0, 10);
}

/** A 40-char commit SHA is shortened like git does; other version strings stay as they are. */
export function shortVersion(v: string): string {
  return /^[0-9a-f]{40}(-dirty)?$/.test(v)
    ? v.slice(0, 12) + (v.endsWith('-dirty') ? '-dirty' : '')
    : v;
}
