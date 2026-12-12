import type { RetrievalConfig } from '../config';
import type { LicenseDto } from '../common/license';
import type { SearchResult, TimingKey } from '../search/search.dto';

/** SSE payloads of POST /api/ask (documented in openapi.json and the README). */

export interface AcceptedEvent {
  requestId: string;
  config: RetrievalConfig;
  k: number;
}

export interface RetrievalEvent {
  results: SearchResult[];
  timingsMs: Partial<Record<TimingKey, number>>;
  license: LicenseDto;
}

export interface QueuedEvent {
  /** 1 = next in line. */
  position: number;
  etaS: number;
}

export interface GeneratingEvent {
  /** Chunk ids of the passages in the prompt, in prompt order (passage 1, 2, ...). A
   * retrieved passage missing here did not fit the token budget. */
  passagesInPrompt: number[];
  /** Chunk ids whose text was cut at a sentence boundary to fit. */
  truncated: number[];
}

export interface TokenEvent {
  /** Next piece of the answer text (plain text, bidi/zero-width characters removed). */
  delta: string;
}

/** Public timings. The prompt and gen values come from llama-server's own `timings`; ttftMs is the
 * api's wall clock from sending the request to the first generated token; queueMs the
 * wait for the slot; retrievalMs ml-serve's total. null when that stage did not run.
 * Cached-token counts are never exposed (PRIV-5). */
export interface AskTimings {
  retrievalMs: number | null;
  queueMs: number | null;
  ttftMs: number | null;
  promptTokens: number | null;
  promptMs: number | null;
  promptTokS: number | null;
  genTokens: number | null;
  genMs: number | null;
  genTokS: number | null;
}

export const ASK_TIMING_KEYS: (keyof AskTimings)[] = [
  'retrievalMs',
  'queueMs',
  'ttftMs',
  'promptTokens',
  'promptMs',
  'promptTokS',
  'genTokens',
  'genMs',
  'genTokS',
];

export type AskOutcome = 'answered' | 'stored' | 'low_relevance' | 'no_passages';

/** Where a stored answer comes from (outcome `stored`): a committed generation run. */
export interface StoredInfo {
  runId: string;
  configName: string;
  subset: string;
  generator: string;
  llamaBuild: string;
}

export interface DoneEvent {
  /** answered: the model ran. stored: the daily generation budget is used up, and this
   * dataset question shows the answer the same model gave it in a stored eval run, from
   * the same passages (no generation now). low_relevance: free text below the relevance
   * gate, no generation. no_passages: nothing retrieved (or nothing fitted), no
   * generation. */
  outcome: AskOutcome;
  /** Plain text. "not in the passages" with no citations = the model found no support. */
  answer: string;
  /** Chunk ids (from the retrieval event), mapped by the api from the model's passage
   * numbers; never more than the passages in the prompt. */
  citations: number[];
  passagesInPrompt: number[];
  /** Dataset questions only. */
  gold?: { answer: string };
  timings: AskTimings;
  promptVersion: string;
  /** outcome stored only. */
  stored?: StoredInfo;
}

export const ASK_ERROR_CODES = [
  'retrieval_unavailable',
  'generator_unavailable',
  'queue_timeout',
  'timeout',
  'truncated',
  'invalid_output',
  'daily_limit',
  'daily_budget_reached',
] as const;
export type AskErrorCode = (typeof ASK_ERROR_CODES)[number];

export interface ErrorEvent {
  code: AskErrorCode;
  message: string;
  retryAfterS?: number;
}

export const ERROR_MESSAGES: Record<AskErrorCode, string> = {
  retrieval_unavailable: 'Retrieval is unavailable, retry shortly.',
  generator_unavailable: 'The generator is unavailable, retry shortly.',
  queue_timeout: 'The generator stayed busy for too long, retry shortly.',
  timeout: 'The answer took too long and was stopped.',
  truncated: 'The answer was cut off before it was complete.',
  invalid_output: 'The model returned an answer in an invalid format.',
  daily_limit: 'Daily ask limit reached for this client.',
  daily_budget_reached: 'The demo has used its generation budget for today.',
};
