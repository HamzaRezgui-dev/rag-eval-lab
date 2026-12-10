import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import type { Pool } from 'pg';
import { ApiError } from '../common/errors';
import { APP_CONFIG, type AppConfig } from '../config';
import { PG_POOL } from './db.module';

/** ml's HotpotQA adapter name (apps/ml/src/rag_eval_ml/adapters/hotpotqa.py, checked by a
 * contract test). */
export const HOTPOTQA_ADAPTER_NAME = 'hotpotqa-distractor-validation';

/** Same rule as ml-serve's resolve_corpus (apps/ml/src/rag_eval_ml/retrieval/corpus.py,
 * ADR-036): a `ready` corpus of the HotpotQA adapter, of SERVE_SUBSET if set. Exactly one
 * row may match; zero or several is an error, never a guess. `loading` is never served.
 * The text equals ml's SERVED_CORPUS_SQL with $n placeholders (contract test). */
export const SERVED_CORPUS_SQL = `SELECT c.id, c.subset, c.corpus_hash
FROM corpus c
WHERE c.name = $1::text AND c.status = 'ready'
  AND ($2::text IS NULL OR c.subset = $2::text)
ORDER BY c.id`;

export type CorpusProblem = 'none' | 'ambiguous';

/**
 * The client's answer when no corpus can be served, following ml's `answers` table
 * (apps/ml/tests/contract/served_corpus_cases.json; a test reads it):
 * - none (no ready corpus yet, e.g. an ingest in progress) is transient: a retryable 503;
 * - ambiguous (several ready corpora and SERVE_SUBSET unset) is permanent until an
 *   operator sets SERVE_SUBSET: 422 config_unavailable, no Retry-After, so clients do
 *   not retry forever.
 */
export function corpusUnavailable(problem: CorpusProblem): ApiError {
  if (problem === 'ambiguous') {
    return new ApiError(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'config_unavailable',
      'No corpus is configured to be served on this deployment.',
    );
  }
  return new ApiError(
    HttpStatus.SERVICE_UNAVAILABLE,
    'corpus_unavailable',
    'No corpus is being served yet, retry shortly.',
    5,
  );
}

/** Picks the served corpus id from the candidate rows, or names the problem. */
export function pickServed(rows: { id: number }[]): number | CorpusProblem {
  if (rows.length === 0) return 'none';
  if (rows.length > 1) return 'ambiguous';
  return Number(rows[0].id);
}

/**
 * Resolves the corpus the api reads questions and gold labels from, per request (like
 * ml-serve), so a re-ingest is picked up at once and the api never shows questions of a
 * different corpus than the one ml searches. Both services read SERVE_SUBSET from the same
 * compose variable.
 */
@Injectable()
export class ServedCorpus {
  private readonly logger = new Logger('ServedCorpus');

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async id(): Promise<number> {
    const subset = this.config.serveSubset;
    const res = await this.pool.query<{ id: number; subset: string }>(SERVED_CORPUS_SQL, [
      HOTPOTQA_ADAPTER_NAME,
      subset,
    ]);
    const picked = pickServed(res.rows);
    if (typeof picked === 'number') return picked;
    // Operator-facing detail goes to the log only; the client gets a fixed body.
    this.logger.warn({
      event: 'corpus_unavailable',
      reason: picked,
      serveSubset: subset,
      readySubsets: res.rows.map((r) => r.subset),
    });
    throw corpusUnavailable(picked);
  }
}
