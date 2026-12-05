export const ALL_CONFIGS = ['fts', 'dense', 'hybrid', 'hybrid_rerank', 'dense:granite'] as const;
export type RetrievalConfig = (typeof ALL_CONFIGS)[number];
export const OFFLINE_ONLY_CONFIGS: readonly RetrievalConfig[] = ['hybrid_rerank', 'dense:granite'];

export interface AppConfig {
  port: number;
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const live = (env.LIVE_CONFIGS ?? 'fts')
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is RetrievalConfig => (ALL_CONFIGS as readonly string[]).includes(s))
    .filter((s) => !OFFLINE_ONLY_CONFIGS.includes(s));
  return {
    port: int(env.PORT, 3001),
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
