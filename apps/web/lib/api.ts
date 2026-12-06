import { errorMessage } from './text';
import type {
  LatestRuns,
  LiveConfig,
  QuestionDetail,
  QuestionPage,
  QuestionType,
  RunComparison,
  RunDetail,
  RunPage,
  RunResultsPage,
  SearchResponse,
  Subset,
} from './types';

/**
 * Typed browser client for the public API, always through web's /api proxy (same origin).
 * URL builders are pure and exported: the contract test checks every URL they can produce
 * against apps/api/openapi.json AND against the proxy allowlist (lib/proxy-rules.ts).
 */

export type Missed = 'one' | 'both';

export interface QuestionsQuery {
  type?: QuestionType;
  subset?: Subset;
  random?: boolean;
  page?: number;
}

export interface RunsQuery {
  kind?: 'retrieval' | 'generation';
  subset?: Subset;
  page?: number;
  pageSize?: number;
}

export interface ResultsQuery {
  type?: QuestionType;
  missed?: Missed;
  k?: number;
  page?: number;
  pageSize?: number;
}

export interface SearchBody {
  question: string;
  config: LiveConfig;
  k?: number;
  questionId?: string;
}

function withQuery(path: string, q: Record<string, string | number | boolean | undefined>) {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(q)) {
    if (value !== undefined && value !== '') qs.set(key, String(value));
  }
  const s = qs.toString();
  return s ? `${path}?${s}` : path;
}

export const paths = {
  search: () => '/api/search',
  questions: (q: QuestionsQuery = {}) => withQuery('/api/questions', { ...q }),
  question: (id: string) => `/api/questions/${encodeURIComponent(id)}`,
  runs: (q: RunsQuery = {}) => withQuery('/api/runs', { ...q }),
  latestRuns: (subset?: Subset) => withQuery('/api/runs/latest', { subset }),
  run: (id: string) => `/api/runs/${encodeURIComponent(id)}`,
  // The comma stays literal in the builder; URLSearchParams encodes it as %2C, which both
  // the proxy and api decode before validating.
  compare: (a: string, b: string) => withQuery('/api/runs/compare', { ids: `${a},${b}` }),
  results: (id: string, q: ResultsQuery = {}) =>
    withQuery(`/api/runs/${encodeURIComponent(id)}/results`, { ...q }),
};

/** A failed API call, with a message fit for the UI (never an upstream body). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfter: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  /** 429 and 503 are worth retrying (busy, model loading, rate limit, db timeout). */
  get retryable(): boolean {
    return this.status === 429 || this.status === 503 || this.status === 502 || this.status === 0;
  }
}

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: { accept: 'application/json', ...(init.headers ?? {}) },
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError(0, 'network', null, errorMessage(0, 'network', null));
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { code?: unknown };
    const code = typeof body.code === 'string' ? body.code : '';
    const retryAfter = res.headers.get('retry-after');
    throw new ApiError(res.status, code, retryAfter, errorMessage(res.status, code, retryAfter));
  }
  return (await res.json()) as T;
}

export const api = {
  search: (body: SearchBody, signal?: AbortSignal) =>
    request<SearchResponse>(paths.search(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    }),
  questions: (q?: QuestionsQuery) => request<QuestionPage>(paths.questions(q)),
  question: (id: string) => request<QuestionDetail>(paths.question(id)),
  runs: (q?: RunsQuery) => request<RunPage>(paths.runs(q)),
  latestRuns: (subset?: Subset, signal?: AbortSignal) =>
    request<LatestRuns>(paths.latestRuns(subset), { signal }),
  run: (id: string, signal?: AbortSignal) => request<RunDetail>(paths.run(id), { signal }),
  compare: (a: string, b: string, signal?: AbortSignal) =>
    request<RunComparison>(paths.compare(a, b), { signal }),
  results: (id: string, q: ResultsQuery, signal?: AbortSignal) =>
    request<RunResultsPage>(paths.results(id, q), { signal }),
};

export function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : 'Request failed.';
}
