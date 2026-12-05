import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ApiError } from '../common/errors';
import { APP_CONFIG, type AppConfig, type RetrievalConfig } from '../config';

export interface RetrieveRequest {
  query: string;
  config: RetrievalConfig;
  k: number;
  questionId?: string;
}

export interface SearchResult {
  chunkId: number;
  rank: number;
  score: number;
  title: string;
  text: string;
  sentences: string[];
  gold?: { isGold: boolean; sentIds: number[] };
}

export interface SearchResponse {
  config: RetrievalConfig;
  k: number;
  results: SearchResult[];
  timingsMs: Record<string, number>;
  license: { spdx: string; attribution: string };
}

export type FetchFn = typeof fetch;
export const FETCH = Symbol('FETCH');

const PASS_THROUGH_422 = new Set(['config_unavailable', 'config_offline_only', 'query_too_long']);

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
  const timings: Record<string, number> = {};
  if (isRecord(body.timingsMs)) {
    for (const [key, v] of Object.entries(body.timingsMs)) {
      if (typeof v === 'number') timings[key] = v;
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

  /** POST /retrieve with a 2 s deadline; one retry on connection refused only. */
  async retrieve(req: RetrieveRequest, requestId: string): Promise<SearchResponse> {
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
          signal: AbortSignal.timeout(Math.max(remaining, 1)),
        });
        return await this.handle(res);
      } catch (err) {
        if (err instanceof ApiError) throw err;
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
    if (res.status === 422 && PASS_THROUGH_422.has(code)) {
      throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, code, 'This request cannot be served.');
    }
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
