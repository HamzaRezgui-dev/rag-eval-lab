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
  ask: AskConfig;
}

/** /api/ask and /internal/answer (M4; ADR-021, ADR-026, threat model 6.9). */
export interface AskConfig {
  /** Ask is served only with an llm API key of 32+ characters (CFG-6); else 503. */
  enabled: boolean;
  llmUrl: string;
  llmApiKey: string;
  /** Per-IP asks per minute (429), counted for every request incl. aborted ones (DOS-17). */
  limitPerMin: number;
  /** DOS-13: generations per client key per UTC day, and for everyone per UTC day. */
  dailyPerClient: number;
  dailyGlobal: number;
  /** Lane G: 1 running + queueMax waiting; adaptive admission above maxWaitMs. */
  queueMax: number;
  maxWaitMs: number;
  /** Initial moving-average job time for ETAs, before any job was measured. */
  initialJobMs: number;
  askDeadlineMs: number;
  retrievalTimeoutMs: number;
  /** Small llm calls (tokenize, apply-template, health, metrics). */
  llmCallTimeoutMs: number;
  /** No byte at all (tokens, progress, SSE pings) from llm for this long = stalled. */
  llmIdleTimeoutMs: number;
  /** First-token deadline = max(firstTokenMinMs, promptTokens / ppFloorTokS + margin). */
  firstTokenMinMs: number;
  ppFloorTokS: number;
  firstTokenMarginMs: number;
  heartbeatMs: number;
  breakerThreshold: number;
  breakerOpenMs: number;
  /** After an aborted generation, wait at most this long for llama-server to report
   * requests_processing 0 before lane G is released (DOS-3, DOS-17). */
  llmDrainMs: number;
  /** RELEVANCE_GATE=off switches the free-text relevance gate off (PI-6). */
  relevanceGate: boolean;
  /** /internal/answer exists only when INTERNAL_ROUTES_ENABLED=true (EXP-7, EXP-11). */
  internalEnabled: boolean;
  internalToken: string;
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

function ms(value: string | undefined, fallback: number): number {
  return int(value, fallback);
}

export function loadAskConfig(env: NodeJS.ProcessEnv = process.env): AskConfig {
  const llmApiKey = env.LLM_API_KEY ?? '';
  const internalEnabled = env.INTERNAL_ROUTES_ENABLED === 'true';
  const internalToken = env.INTERNAL_TOKEN ?? '';
  if (internalEnabled && internalToken.length < 32) {
    // A guessable token on a generation endpoint is worse than no endpoint (EXP-7).
    throw new Error('INTERNAL_ROUTES_ENABLED=true needs an INTERNAL_TOKEN of 32+ characters');
  }
  return {
    enabled: llmApiKey.length >= 32,
    llmUrl: (env.LLM_URL ?? 'http://llm:8080').replace(/\/+$/, ''),
    llmApiKey,
    limitPerMin: int(env.ASK_LIMIT_PER_MIN, 4),
    dailyPerClient: int(env.ASK_DAILY_PER_CLIENT, 20),
    dailyGlobal: int(env.ASK_DAILY_GLOBAL, 500),
    queueMax: int(env.ASK_QUEUE_MAX, 3),
    maxWaitMs: ms(env.ASK_MAX_WAIT_MS, 45_000),
    initialJobMs: ms(env.ASK_INITIAL_JOB_MS, 20_000),
    askDeadlineMs: ms(env.ASK_DEADLINE_MS, 120_000),
    retrievalTimeoutMs: ms(env.ML_TIMEOUT_MS, 2000),
    llmCallTimeoutMs: ms(env.LLM_CALL_TIMEOUT_MS, 2000),
    llmIdleTimeoutMs: ms(env.LLM_IDLE_TIMEOUT_MS, 15_000),
    firstTokenMinMs: ms(env.LLM_FIRST_TOKEN_MIN_MS, 40_000),
    ppFloorTokS: int(env.LLM_PP_FLOOR_TOK_S, 20),
    firstTokenMarginMs: ms(env.LLM_FIRST_TOKEN_MARGIN_MS, 10_000),
    heartbeatMs: ms(env.ASK_HEARTBEAT_MS, 10_000),
    breakerThreshold: int(env.LLM_BREAKER_THRESHOLD, 3),
    breakerOpenMs: ms(env.LLM_BREAKER_OPEN_MS, 30_000),
    llmDrainMs: ms(env.LLM_DRAIN_MS, 30_000),
    relevanceGate: (env.RELEVANCE_GATE ?? 'on') !== 'off',
    internalEnabled,
    internalToken,
  };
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
    ask: loadAskConfig(env),
  };
}

/** The one config instance read from the environment at startup. Everything (DI via
 * APP_CONFIG, throttler limits, decorators, main.ts) uses this object. */
export const runtimeConfig: AppConfig = loadConfig();
