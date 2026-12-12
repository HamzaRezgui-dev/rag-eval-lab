import { ApiError } from './api';
import { SseParser } from './sse';
import { errorMessage } from './text';
import type { License, LiveConfig, SearchResult, SearchTimings } from './types';

/**
 * Client for POST /api/ask (server-sent events through web's proxy). The payload types
 * mirror apps/api/src/ask/ask.types.ts and the Ask*Event schemas in apps/api/openapi.json;
 * lib/contract.test.ts validates the fixtures typed with them against those schemas.
 */

export interface AskBody {
  question: string;
  config: LiveConfig;
  k?: number;
  questionId?: string;
}

export const ASK_KS = [1, 2, 3, 4, 5];
/** k_gen 3 is the measured default (ADR-026). */
export const DEFAULT_ASK_K = 3;

export interface AskAcceptedEvent {
  requestId: string;
  config: string;
  k: number;
}

export interface AskRetrievalEvent {
  results: SearchResult[];
  timingsMs: SearchTimings;
  license: License;
}

export interface AskQueuedEvent {
  position: number;
  etaS: number;
}

export interface AskGeneratingEvent {
  passagesInPrompt: number[];
  truncated: number[];
}

export interface AskTokenEvent {
  delta: string;
}

/** Public timings; prompt and gen values come from llama-server's own `timings`. */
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

export type AskOutcome = 'answered' | 'stored' | 'low_relevance' | 'no_passages';

/** outcome stored: the eval run the answer was taken from (nothing generated now). */
export interface AskStoredInfo {
  runId: string;
  configName: string;
  subset: string;
  generator: string;
  llamaBuild: string;
}

export interface AskDoneEvent {
  outcome: AskOutcome;
  answer: string;
  citations: number[];
  passagesInPrompt: number[];
  gold?: { answer: string };
  timings: AskTimings;
  promptVersion: string;
  stored?: AskStoredInfo;
}

/** Both outcomes that carry a model answer: generated now, or stored from an eval run. */
export const hasModelAnswer = (d: AskDoneEvent | null | undefined): d is AskDoneEvent =>
  d?.outcome === 'answered' || d?.outcome === 'stored';

export const ASK_STREAM_ERROR_CODES = [
  'retrieval_unavailable',
  'generator_unavailable',
  'queue_timeout',
  'timeout',
  'truncated',
  'invalid_output',
  'daily_limit',
  'daily_budget_reached',
] as const;
export type AskStreamErrorCode = (typeof ASK_STREAM_ERROR_CODES)[number];

export interface AskErrorEvent {
  code: AskStreamErrorCode;
  message: string;
  retryAfterS?: number;
}

export type AskEvent =
  | { type: 'accepted'; data: AskAcceptedEvent }
  | { type: 'retrieval'; data: AskRetrievalEvent }
  | { type: 'queued'; data: AskQueuedEvent }
  | { type: 'generating'; data: AskGeneratingEvent }
  | { type: 'token'; data: AskTokenEvent }
  | { type: 'done'; data: AskDoneEvent }
  | { type: 'error'; data: AskErrorEvent };

// --- payload guards: just enough shape checking that the UI never reads a missing field.

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isNumOrNull = (v: unknown) => v === null || isNum(v);
const isNumArray = (v: unknown): v is number[] => Array.isArray(v) && v.every(isNum);
const isStr = (v: unknown): v is string => typeof v === 'string';

function isResult(v: unknown): v is SearchResult {
  return (
    isObj(v) &&
    isNum(v.chunkId) &&
    isNum(v.rank) &&
    isNum(v.score) &&
    isStr(v.title) &&
    isStr(v.text) &&
    Array.isArray(v.sentences) &&
    v.sentences.every(isStr)
  );
}

const TIMING_KEYS: (keyof AskTimings)[] = [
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

const STORED_KEYS: (keyof AskStoredInfo)[] = [
  'runId',
  'configName',
  'subset',
  'generator',
  'llamaBuild',
];

const GUARDS: { [K in AskEvent['type']]: (d: Obj) => boolean } = {
  accepted: (d) => isStr(d.requestId) && isStr(d.config) && isNum(d.k),
  retrieval: (d) =>
    Array.isArray(d.results) && d.results.every(isResult) && isObj(d.timingsMs) && isObj(d.license),
  queued: (d) => isNum(d.position) && isNum(d.etaS),
  generating: (d) => isNumArray(d.passagesInPrompt) && isNumArray(d.truncated),
  token: (d) => isStr(d.delta),
  done: (d) =>
    (d.outcome === 'answered' ||
      d.outcome === 'stored' ||
      d.outcome === 'low_relevance' ||
      d.outcome === 'no_passages') &&
    isStr(d.answer) &&
    isNumArray(d.citations) &&
    isNumArray(d.passagesInPrompt) &&
    isObj(d.timings) &&
    TIMING_KEYS.every((k) => isNumOrNull((d.timings as Obj)[k])) &&
    (d.gold === undefined || (isObj(d.gold) && isStr(d.gold.answer))) &&
    // a stored answer always says where it comes from; no other outcome has that block
    (d.outcome === 'stored'
      ? isObj(d.stored) && STORED_KEYS.every((k) => isStr((d.stored as Obj)[k]))
      : d.stored === undefined),
  error: (d) =>
    isStr(d.code) && (ASK_STREAM_ERROR_CODES as readonly string[]).includes(d.code as string),
};

export class AskProtocolError extends Error {
  constructor(readonly event: string) {
    super(`Malformed ${event} event.`);
    this.name = 'AskProtocolError';
  }
}

/**
 * One raw SSE event to a typed ask event. Unknown names give null (ignored, XSS-3); a
 * known name with a payload that is not JSON or not the documented shape throws.
 */
export function toAskEvent(name: string, data: string): AskEvent | null {
  if (!Object.hasOwn(GUARDS, name)) return null;
  const type = name as AskEvent['type'];
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new AskProtocolError(type);
  }
  if (!isObj(parsed) || !GUARDS[type](parsed)) throw new AskProtocolError(type);
  return { type, data: parsed } as unknown as AskEvent;
}

/** The stream closed before a done or error event. */
export class AskStreamEnded extends Error {
  constructor() {
    super('The answer stream closed early.');
    this.name = 'AskStreamEnded';
  }
}

export const ASK_PATH = '/api/ask';

/**
 * POST /api/ask and deliver each event to `onEvent` as it arrives. Resolves after the
 * terminal event (done or error). Rejects with ApiError for a refusal before the stream
 * (plain JSON, see openapi.json), AskStreamEnded if the stream stops without a terminal
 * event, AskProtocolError for a malformed known event, or the AbortError of `signal`.
 */
export async function streamAsk(
  body: AskBody,
  onEvent: (ev: AskEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(ASK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
      cache: 'no-store',
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ApiError(0, 'network', null, errorMessage(0, 'network', null));
  }
  const contentType = res.headers.get('content-type') ?? '';
  if (!res.ok || !contentType.startsWith('text/event-stream') || !res.body) {
    const json = (await res.json().catch(() => ({}))) as { code?: unknown };
    const code = typeof json.code === 'string' ? json.code : '';
    const retryAfter = res.headers.get('retry-after');
    // The message here is a placeholder: the Ask UI shows its own text per code.
    throw new ApiError(res.status, code, retryAfter, errorMessage(res.status, code, retryAfter));
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const parser = new SseParser();
  let finished = false;
  const deliver = (text: string) => {
    for (const raw of parser.push(text)) {
      if (finished) return;
      const ev = toAskEvent(raw.event, raw.data);
      if (!ev) continue;
      onEvent(ev);
      if (ev.type === 'done' || ev.type === 'error') finished = true;
    }
  };
  try {
    while (!finished) {
      const { done, value } = await reader.read();
      if (done) {
        deliver(decoder.decode());
        parser.end();
        break;
      }
      deliver(decoder.decode(value, { stream: true }));
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    if (err instanceof AskProtocolError) {
      await reader.cancel().catch(() => undefined);
      throw err;
    }
    throw new AskStreamEnded();
  }
  if (finished) {
    await reader.cancel().catch(() => undefined);
    return;
  }
  throw new AskStreamEnded();
}

// --- UI texts. Fixed per code; never the api's `message` or any model text (XSS-4).

export interface AskProblem {
  /** api code, or a client-side one: network, stream_ended, protocol. */
  code: string;
  status: number;
  retryAfterS: number | null;
}

export interface AskProblemText {
  title: string;
  detail: string;
  retryable: boolean;
}

function waitText(s: number | null): string {
  if (s === null || !Number.isFinite(s) || s <= 0) return 'Retry shortly.';
  if (s < 120) return `Retry in ${Math.ceil(s)} s.`;
  return `Retry in about ${Math.ceil(s / 60)} min.`;
}

const ASK_DISABLED_TEXT: AskProblemText = {
  title: 'Ask is not enabled here',
  detail: 'This deployment runs without the answer generator. Search and the Eval lab still work.',
  retryable: false,
};

export function askProblemText(p: AskProblem): AskProblemText {
  const wait = waitText(p.retryAfterS);
  switch (p.code) {
    case 'ask_in_progress':
      return {
        title: 'Another ask is still running',
        detail: `Only one ask at a time per visitor (maybe one is open in another tab). ${wait}`,
        retryable: true,
      };
    case 'rate_limited':
      return { title: 'Too many asks', detail: `Slow down a little. ${wait}`, retryable: true };
    case 'daily_limit':
      return {
        title: 'Daily ask limit reached',
        detail:
          'You have used your asks for today on this demo. The limit resets at midnight UTC. ' +
          'Search and the Eval lab still work.',
        retryable: false,
      };
    case 'daily_budget_reached':
      return {
        title: 'Generation budget used up for today',
        detail:
          'This demo runs on one small CPU server and has used its answers for today. ' +
          'It resets at midnight UTC. Search and the Eval lab still work.',
        retryable: false,
      };
    case 'ask_disabled':
      return ASK_DISABLED_TEXT;
    case 'generator_unavailable':
      // Fallback for an api from before ask_disabled: it said generator_unavailable
      // without Retry-After when Ask was off.
      if (p.status === 503 && p.retryAfterS === null) return ASK_DISABLED_TEXT;
      return {
        title: 'The answer generator is unavailable',
        detail: `The local model is not responding right now. ${wait}`,
        retryable: true,
      };
    case 'busy':
      return {
        title: 'The generator is busy',
        detail: `The single generation slot and its queue are full. ${wait}`,
        retryable: true,
      };
    case 'queue_timeout':
      return {
        title: 'Waited too long for the generator',
        detail: `Other asks kept the single generation slot busy. ${wait}`,
        retryable: true,
      };
    case 'retrieval_unavailable':
      return {
        title: 'Retrieval is unavailable',
        detail: `Passages could not be retrieved, so no answer was generated. ${wait}`,
        retryable: true,
      };
    case 'corpus_unavailable':
    case 'db_timeout':
    case 'db_unavailable':
      return {
        title: 'The search index is not ready',
        detail: `The database is busy, restarting or not loaded yet. ${wait}`,
        retryable: true,
      };
    case 'timeout':
      return {
        title: 'The answer took too long',
        detail: 'Generation on this CPU-only server ran past its time limit and was stopped.',
        retryable: true,
      };
    case 'truncated':
      return {
        title: 'The answer was cut off',
        detail: 'The model hit its length limit before finishing, so its text is not shown.',
        retryable: true,
      };
    case 'invalid_output':
      return {
        title: 'The model gave an invalid answer',
        detail:
          'Its output did not have the required format, so it is not shown. Try again or ' +
          'rephrase the question.',
        retryable: true,
      };
    case 'question_too_long':
      return {
        title: 'Question too long for the model',
        detail: 'Questions are limited to 96 model tokens (roughly 60 words). Shorten it.',
        retryable: false,
      };
    case 'question_mismatch':
      return {
        title: 'Question changed',
        detail: 'The text no longer matches the picked dataset question. Pick it again.',
        retryable: false,
      };
    case 'stream_ended':
      return {
        title: 'Connection closed early',
        detail: 'The answer stream stopped before the answer was complete. Retry shortly.',
        retryable: true,
      };
    case 'protocol':
      return {
        title: 'Unexpected response',
        detail: 'The answer stream could not be read. Retry shortly.',
        retryable: true,
      };
    default: {
      const retryAfter = p.retryAfterS === null ? null : String(p.retryAfterS);
      const status = p.status;
      return {
        title: 'Ask failed',
        detail: errorMessage(status, p.code, retryAfter),
        retryable: status === 0 || status === 429 || status === 502 || status === 503,
      };
    }
  }
}

export function problemOf(err: unknown): AskProblem {
  if (err instanceof ApiError) {
    const n = err.retryAfter !== null ? Number(err.retryAfter) : NaN;
    return {
      code: err.code,
      status: err.status,
      retryAfterS: Number.isFinite(n) ? n : null,
    };
  }
  if (err instanceof AskProtocolError) return { code: 'protocol', status: 200, retryAfterS: null };
  return { code: 'stream_ended', status: 200, retryAfterS: null };
}

/** Matches the api's "no support" answer, compared loosely (case, punctuation). */
export function isNotInPassages(answer: string): boolean {
  return (
    answer
      .trim()
      .toLowerCase()
      .replace(/[.!]+$/, '') === 'not in the passages'
  );
}
