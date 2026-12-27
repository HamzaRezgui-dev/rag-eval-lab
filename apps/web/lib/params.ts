import type { Missed } from './api';
import { HEADLINE_METRICS } from './metrics';
import type { LiveConfig, QuestionType, Subset } from './types';

/**
 * Parsing of page query strings (shareable dashboard URLs). Anything unexpected falls back
 * to a default instead of reaching the API: the values are re-validated by the proxy and
 * by api anyway, this only keeps the UI state sane.
 */

export type RawParams = Record<string, string | string[] | undefined>;

const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const QUESTION_ID = /^[0-9a-f]{24}$/;

export const LIVE_CONFIGS: LiveConfig[] = ['dense', 'hybrid', 'fts'];
/** Default live config: dense:bge beats hybrid (RRF) on the stored dev2000 runs (ADR-009 amendment). */
export const DEFAULT_CONFIG: LiveConfig = 'dense';
/** k options offered by the search page; any k in 1..20 (api SearchDto bounds) is accepted
 * from a link, e.g. from the failure explorer, and added to the options. */
export const SEARCH_KS = [1, 2, 5, 10, 20];
export const DEFAULT_K = 10;
export const SUBSETS: Subset[] = ['dev2000', 'full', 'ci'];
export const DEFAULT_SUBSET: Subset = 'dev2000';
/** Released as stored runs only: Search and Ask never serve this corpus (ADR-055). */
export const RUNS_ONLY_SUBSET: Subset = 'full';
export const CUTOFF_KS = [1, 2, 5, 10, 20];

function intIn(v: string | undefined, min: number, max: number, dflt: number): number {
  if (!v || !/^[0-9]{1,4}$/.test(v)) return dflt;
  const n = Number(v);
  return n >= min && n <= max ? n : dflt;
}

export function parseSearchPage(sp: RawParams): { config: LiveConfig; k: number } {
  const config = one(sp.config);
  return {
    config: LIVE_CONFIGS.includes(config as LiveConfig) ? (config as LiveConfig) : DEFAULT_CONFIG,
    k: intIn(one(sp.k), 1, 20, DEFAULT_K),
  };
}

/** Query string of a search page URL, the inverse of parseSearchPage plus the question id.
 * Defaults (dense, k 10) are left out; free text never goes in (PRIV-2). */
export function searchPageQuery(qid: string | null, config: LiveConfig, k: number): string {
  const qs = new URLSearchParams();
  if (qid) qs.set('qid', qid);
  if (config !== DEFAULT_CONFIG) qs.set('config', config);
  if (k !== DEFAULT_K) qs.set('k', String(k));
  return qs.toString();
}

/** Search page URL for a link made when search lived at / (/?qid=...), else null. */
export function legacySearchUrl(sp: RawParams): string | null {
  const qid = one(sp.qid);
  if (sp.qid === undefined && sp.config === undefined && sp.k === undefined) return null;
  const { config, k } = parseSearchPage(sp);
  const query = searchPageQuery(qid && QUESTION_ID.test(qid) ? qid : null, config, k);
  return query ? `/search?${query}` : '/search';
}

export function parseEvalPage(sp: RawParams): { subset: Subset; metric: string } {
  const subset = one(sp.subset) as Subset;
  const metric = one(sp.metric) ?? '';
  return {
    subset: SUBSETS.includes(subset) ? subset : DEFAULT_SUBSET,
    metric: (HEADLINE_METRICS as readonly string[]).includes(metric) ? metric : HEADLINE_METRICS[0],
  };
}

export function parseCompareIds(sp: RawParams): [string, string] | null {
  const parts = (one(sp.ids) ?? '').toLowerCase().split(',');
  if (parts.length !== 2 || !parts.every((p) => UUID.test(p))) return null;
  return [parts[0], parts[1]];
}

export interface ResultsFilters {
  type: QuestionType | '';
  missed: Missed | '';
  k: number;
  page: number;
}

export const DEFAULT_RESULTS_FILTERS: ResultsFilters = { type: '', missed: 'one', k: 10, page: 1 };

export function parseResultsPage(sp: RawParams): ResultsFilters {
  const type = one(sp.type);
  const missed = one(sp.missed);
  return {
    type: type === 'bridge' || type === 'comparison' ? type : '',
    // "all" is explicit in the URL so that the default (missed one) stays the landing view.
    missed: missed === 'both' || missed === 'one' ? missed : missed === 'all' ? '' : 'one',
    k: intIn(one(sp.k), 1, 20, 10),
    page: intIn(one(sp.page), 1, 500, 1),
  };
}

/** Query string for a results page URL (the inverse of parseResultsPage). */
export function resultsPageQuery(f: ResultsFilters): string {
  const qs = new URLSearchParams();
  if (f.type) qs.set('type', f.type);
  qs.set('missed', f.missed || 'all');
  qs.set('k', String(f.k));
  if (f.page > 1) qs.set('page', String(f.page));
  return qs.toString();
}
