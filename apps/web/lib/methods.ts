import { groupValue } from './metrics';
import type { Group, RunSummary } from './types';

/**
 * The three search methods the site compares, picked from the latest stored runs for the
 * charts and headlines. Like lib/metrics.ts, nothing here computes a metric; the claims in
 * headlines (`meaningWins`, `keywordHurts`) are checked against the runs every time, so the
 * page cannot keep saying something the stored numbers no longer show.
 */

export type MethodId = 'dense' | 'hybrid' | 'fts';
export const METHODS: MethodId[] = ['dense', 'hybrid', 'fts'];

export const METHOD_NAME: Record<MethodId, string> = {
  dense: 'Meaning',
  hybrid: 'Combined',
  fts: 'Keyword',
};

const CONFIG_NAME: Record<MethodId, string> = {
  dense: 'dense:bge',
  hybrid: 'hybrid',
  fts: 'fts',
};

/** Cutoffs of the charts: both passages in the top k. k = 1 cannot hold two passages. */
export const CHART_KS = [2, 5, 10, 20] as const;
export type ChartK = (typeof CHART_KS)[number];

export const bothHit = (k: number) => `both_hit@${k}`;

/** The cutoff a metric name stands for, if it is one the charts show. */
export function chartK(metric: string): ChartK | null {
  return CHART_KS.find((k) => bothHit(k) === metric) ?? null;
}

export type MethodRuns = Partial<Record<MethodId, RunSummary>>;

function newest(runs: RunSummary[]): RunSummary | undefined {
  return runs.reduce<RunSummary | undefined>(
    (best, r) => (!best || Date.parse(r.createdAt) > Date.parse(best.createdAt) ? r : best),
    undefined,
  );
}

/**
 * One run per method. HNSW is what the site serves, so it wins over the exact reference.
 * The api returns one run per config hash: after a config change the old run is still in
 * the list, so the newest is taken, whatever the order of the list.
 */
export function methodRuns(runs: RunSummary[]): MethodRuns {
  const out: MethodRuns = {};
  for (const m of METHODS) {
    const own = runs.filter((r) => r.configName === CONFIG_NAME[m]);
    const run = newest(own.filter((r) => r.searchMode !== 'exact')) ?? newest(own);
    if (run) out[m] = run;
  }
  return out;
}

/** The exact-scan dense run, when it is stored next to the HNSW one. */
export function exactDense(runs: RunSummary[]): RunSummary | null {
  const dense = methodRuns(runs).dense;
  return (
    newest(
      runs.filter(
        (r) => r.configName === CONFIG_NAME.dense && r.searchMode === 'exact' && r !== dense,
      ),
    ) ?? null
  );
}

/** Same passages and same number of questions: without that, no claim across methods. */
function comparable(m: MethodRuns): boolean {
  const runs = METHODS.map((id) => m[id]);
  return runs.every(
    (r) =>
      r !== undefined &&
      r.corpusSize === runs[0]?.corpusSize &&
      r.nQuestions === runs[0]?.nQuestions,
  );
}

export function bothFound(
  run: RunSummary | undefined,
  group: Group,
  k: number,
): number | undefined {
  return run && groupValue(run.metrics, group, bothHit(k));
}

function beats(a: number | undefined, b: number | undefined, by = 0): boolean {
  return typeof a === 'number' && typeof b === 'number' && a > b && a - b >= by;
}

/**
 * Dense beats both others at every chart cutoff over all questions. Speed is not part of
 * the claim: the stored times leave out computing the question vector (EvalCharts says so).
 */
export function meaningWins(m: MethodRuns): boolean {
  return (
    comparable(m) &&
    CHART_KS.every(
      (k) =>
        beats(bothFound(m.dense, 'overall', k), bothFound(m.hybrid, 'overall', k)) &&
        beats(bothFound(m.dense, 'overall', k), bothFound(m.fts, 'overall', k)),
    )
  );
}

/** A smaller drop than this (5 points) is not worth a headline. */
export const MIN_DROP = 0.05;

/** Mixing keyword results into dense clearly lowers both-hit@10. */
export function keywordHurts(m: MethodRuns): boolean {
  return (
    comparable(m) &&
    beats(bothFound(m.dense, 'overall', 10), bothFound(m.hybrid, 'overall', 10), MIN_DROP)
  );
}

/** 0.5815 -> "58.2%". The nudge keeps exact halves from rounding down in binary. */
export function fmtShare(v: number | undefined): string {
  return typeof v === 'number' && Number.isFinite(v)
    ? `${(Math.round(v * 1000 + 1e-6) / 10).toFixed(1)}%`
    : '-';
}
