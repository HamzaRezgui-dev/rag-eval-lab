export const ALL_CONFIGS = ['fts', 'dense', 'hybrid', 'hybrid_rerank', 'dense:granite'] as const;
export type RetrievalConfig = (typeof ALL_CONFIGS)[number];
export const OFFLINE_ONLY_CONFIGS: readonly RetrievalConfig[] = ['hybrid_rerank', 'dense:granite'];

/** Corpus subsets ml can serve: the keys of SUBSET_SIZES in
 * apps/ml/src/rag_eval_ml/subsets.py (contract test). gen200 tags questions, not corpora. */
export const SERVE_SUBSETS = ['ci', 'dev2000', 'full'] as const;

export interface AppConfig {
  port: number;
  /** SERVE_SUBSET, shared with ml-serve (ADR-036); null = exactly one ready corpus. */
  serveSubset: string | null;
  mlUrl: string;
  mlTimeoutMs: number;
  liveConfigs: RetrievalConfig[];
  searchLimitPerMin: number;
  readLimitPerMin: number;
  unknownClientLimitPerMin: number;
}

export const APP_CONFIG = Symbol('APP_CONFIG');

function int(value: string | undefined, fallback: number): number {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Same rule as ml's Settings: unset or empty -> null; anything not a known subset is a
 * startup error (a typo must not silently serve "whatever single corpus exists"). */
export function serveSubsetOf(value: string | undefined): string | null {
  const v = (value ?? '').trim();
  if (!v) return null;
  if (!(SERVE_SUBSETS as readonly string[]).includes(v)) {
    throw new Error(`SERVE_SUBSET must be one of ${SERVE_SUBSETS.join(', ')} or empty`);
  }
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const live = (env.LIVE_CONFIGS ?? 'fts')
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is RetrievalConfig => (ALL_CONFIGS as readonly string[]).includes(s))
    .filter((s) => !OFFLINE_ONLY_CONFIGS.includes(s));
  return {
    port: int(env.PORT, 3001),
    serveSubset: serveSubsetOf(env.SERVE_SUBSET),
    mlUrl: (env.ML_URL ?? 'http://ml:8000').replace(/\/+$/, ''),
    mlTimeoutMs: int(env.ML_TIMEOUT_MS, 2000),
    liveConfigs: live,
    // threat model DOS-5 suggests 30-60/min per IP for search; reads are cheap.
    searchLimitPerMin: int(env.SEARCH_LIMIT_PER_MIN, 30),
    readLimitPerMin: int(env.READ_LIMIT_PER_MIN, 120),
    // Requests without X-Client-IP share one strict bucket (DOS-1), never "no limit".
    unknownClientLimitPerMin: int(env.UNKNOWN_CLIENT_LIMIT_PER_MIN, 10),
  };
}

/** The one config instance read from the environment at startup. Everything (DI via
 * APP_CONFIG, throttler limits, decorators, main.ts) uses this object. */
export const runtimeConfig: AppConfig = loadConfig();
