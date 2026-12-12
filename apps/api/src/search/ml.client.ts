import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ApiError } from '../common/errors';
import { APP_CONFIG, type AppConfig, type RetrievalConfig } from '../config';
import { TIMING_KEYS, type SearchResponse, type SearchResult, type TimingKey } from './search.dto';

export type { SearchResponse, SearchResult } from './search.dto';

export interface RetrieveRequest {
  query: string;
  config: RetrievalConfig;
  k: number;
  questionId?: string;
}

export type FetchFn = typeof fetch;
export const FETCH = Symbol('FETCH');

/** ml 422 codes that are the client's business, with the text the client gets. */
const PASS_THROUGH_422: Record<string, string> = {
  config_unavailable: 'This retrieval config is not served by this deployment.',
  config_offline_only: 'This config is evaluated offline only (too expensive for this CPU).',
  query_too_long: 'The question is too long.',
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Copy only known fields with checked types: never forward an upstream body blindly. */
export function toSearchResponse(body: unknown): SearchResponse {
  if (!isRecord(body) || !Array.isArray(body.results)) throw new Error('bad ml response');
  const results = body.results.map((r: unknown): SearchResult => {
    if (!isRecord(r)) throw new Error('bad result');
    const out: SearchResult = {
      chunkId: Number(r.chunkId),
      rank: Number(r.rank),
      score: Number(r.score),
      title: str(r.title),
      text: str(r.text),
      sentences: Array.isArray(r.sentences) ? r.sentences.map(str) : [],
    };
    if (isRecord(r.gold)) {
      out.gold = {
        isGold: r.gold.isGold === true,
        sentIds: Array.isArray(r.gold.sentIds) ? r.gold.sentIds.map(Number) : [],
      };
    }
    return out;
  });
  // Known stage keys only (fts, dense and hybrid each send a subset of them).
  const timings: Partial<Record<TimingKey, number>> = {};
  if (isRecord(body.timingsMs)) {
    for (const key of TIMING_KEYS) {
      const v = body.timingsMs[key];
      if (typeof v === 'number' && Number.isFinite(v)) timings[key] = v;
    }
  }
  const lic = isRecord(body.license) ? body.license : {};
  return {
    config: body.config as RetrievalConfig,
    k: Number(body.k),
    results,
    timingsMs: timings,
    license: { spdx: str(lic.spdx), attribution: str(lic.attribution) },
  };
}

function isConnRefused(err: unknown): boolean {
  const cause = (err as { cause?: { code?: string } })?.cause;
  return cause?.code === 'ECONNREFUSED';
}

@Injectable()
export class MlClient {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(FETCH) private readonly fetchFn: FetchFn,
  ) {}

  /** POST /retrieve with a 2 s deadline; one retry on connection refused only. `signal`
   * (an ask's client-abort / deadline signal) aborts the call too (DOS-17). */
  async retrieve(
    req: RetrieveRequest,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<SearchResponse> {
    const deadline = Date.now() + this.config.mlTimeoutMs;
    let attempt = 0;
    for (;;) {
      attempt += 1;
      const remaining = deadline - Date.now();
      try {
        const res = await this.fetchFn(`${this.config.mlUrl}/retrieve`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-request-id': requestId },
          body: JSON.stringify(req),
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(remaining, 1))])
            : AbortSignal.timeout(Math.max(remaining, 1)),
        });
        return await this.handle(res);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        if (signal?.aborted) throw err;
        if (attempt === 1 && isConnRefused(err) && deadline - Date.now() > 100) continue;
        throw new ApiError(
          HttpStatus.SERVICE_UNAVAILABLE,
          'retrieval_unavailable',
          'Retrieval is unavailable, retry shortly.',
          5,
        );
      }
    }
  }

  private async handle(res: Response): Promise<SearchResponse> {
    if (res.ok) return toSearchResponse(await res.json());
    const body: unknown = await res.json().catch(() => ({}));
    const code = isRecord(body) && typeof body.code === 'string' ? body.code : '';
    if (res.status === 422 && Object.hasOwn(PASS_THROUGH_422, code)) {
      throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, code, PASS_THROUGH_422[code]);
    }
    // Every ml 503 (busy, db_unavailable, timeout, not_ready = model loading or no
    // servable corpus) is retryable: one public code, ml's Retry-After clamped to 1..60.
    if (res.status === 503) {
      const retry = Number.parseInt(res.headers.get('retry-after') ?? '1', 10);
      throw new ApiError(
        HttpStatus.SERVICE_UNAVAILABLE,
        'busy',
        'Retrieval is busy, retry shortly.',
        Number.isFinite(retry) && retry > 0 ? Math.min(retry, 60) : 1,
      );
    }
    throw new ApiError(
      HttpStatus.SERVICE_UNAVAILABLE,
      'retrieval_unavailable',
      'Retrieval is unavailable, retry shortly.',
      5,
    );
  }
}
