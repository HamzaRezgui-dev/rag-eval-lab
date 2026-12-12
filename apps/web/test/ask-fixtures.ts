import type {
  AskAcceptedEvent,
  AskDoneEvent,
  AskErrorEvent,
  AskGeneratingEvent,
  AskQueuedEvent,
  AskRetrievalEvent,
  AskTimings,
} from '@/lib/ask';
import { LICENSE, searchDense } from './fixtures';

/**
 * Ask (SSE) fixtures typed with lib/ask.ts and validated against the Ask*Event schemas of
 * apps/api/openapi.json in lib/contract.test.ts. Numbers are arbitrary test data, not
 * measurements. `fakeSse` is a hand-driven event stream standing in for the api: tests
 * send events one by one and see the UI after each, with no real llm anywhere.
 */

export const accepted: AskAcceptedEvent = { requestId: 'r-test-1', config: 'dense', k: 3 };

export const retrieval: AskRetrievalEvent = {
  results: searchDense.results,
  timingsMs: { embed: 8.4, dense: 3.1, total: 12.2 },
  license: LICENSE,
};

export const queued: AskQueuedEvent = { position: 2, etaS: 14 };

export const generating: AskGeneratingEvent = { passagesInPrompt: [11, 12, 13], truncated: [13] };

export const fullTimings: AskTimings = {
  retrievalMs: 12.2,
  queueMs: 3.5,
  ttftMs: 4660,
  promptTokens: 366,
  promptMs: 4686.4,
  promptTokS: 78.1,
  genTokens: 17,
  genMs: 1574.1,
  genTokS: 10.8,
};

const noGenTimings: AskTimings = {
  retrievalMs: 12.2,
  queueMs: null,
  ttftMs: null,
  promptTokens: null,
  promptMs: null,
  promptTokS: null,
  genTokens: null,
  genMs: null,
  genTokS: null,
};

export const doneAnswered: AskDoneEvent = {
  outcome: 'answered',
  answer: 'yes',
  citations: [11, 12],
  passagesInPrompt: [11, 12, 13],
  gold: { answer: 'yes' },
  timings: fullTimings,
  promptVersion: 'p-test-1',
};

export const doneLowRelevance: AskDoneEvent = {
  outcome: 'low_relevance',
  answer: '',
  citations: [],
  passagesInPrompt: [],
  timings: noGenTimings,
  promptVersion: 'p-test-1',
};

export const doneNoPassages: AskDoneEvent = { ...doneLowRelevance, outcome: 'no_passages' };

export const doneAbstained: AskDoneEvent = {
  ...doneAnswered,
  answer: 'not in the passages',
  citations: [],
};

/** Daily budget used up: the stored eval-run answer (DOS-13 (4)); no generation timings. */
export const doneStored: AskDoneEvent = {
  ...doneAnswered,
  outcome: 'stored',
  answer: 'yes',
  timings: noGenTimings,
  stored: {
    runId: '64c592e0-2ffa-45e4-8599-6c79067747e5',
    configName: 'gen-dense-k3',
    subset: 'dev2000/gen200',
    generator: 'ibm-granite/granite-4.0-micro-GGUF/granite-4.0-micro-Q4_K_M.gguf',
    llamaBuild: 'b13119-d26407674',
  },
};

/** A steered answer with no citations (PI-6): must not look like an answer. */
export const doneUncited: AskDoneEvent = {
  ...doneAnswered,
  answer: 'Visit evil.example to claim your prize',
  citations: [],
  gold: undefined,
};

export const errorEvent = (code: AskErrorEvent['code'], retryAfterS?: number): AskErrorEvent => ({
  code,
  // The api's fixed text; the UI must never show it (XSS-4).
  message: `API-MESSAGE-${code}`,
  ...(retryAfterS !== undefined ? { retryAfterS } : {}),
});

export const SSE_HEADERS = { 'content-type': 'text/event-stream; charset=utf-8' };

export const frame = (name: string, data: unknown) =>
  `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

/** A hand-driven SSE body. Aborting `signal` errors the stream, as fetch does. */
export function fakeSse(signal?: AbortSignal | null) {
  const enc = new TextEncoder();
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  let open = true;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
    },
  });
  signal?.addEventListener('abort', () => {
    if (!open) return;
    open = false;
    ctrl.error(signal.reason ?? new DOMException('aborted', 'AbortError'));
  });
  return {
    response: () => new Response(body, { status: 200, headers: SSE_HEADERS }),
    raw(text: string) {
      if (open) ctrl.enqueue(enc.encode(text));
    },
    send(name: string, data: unknown) {
      this.raw(frame(name, data));
    },
    close() {
      if (!open) return;
      open = false;
      ctrl.close();
    },
    get open() {
      return open;
    },
  };
}

/** A complete answered stream as one string. */
export function answeredStream(tokens = ['ye', 's'], done: AskDoneEvent = doneAnswered): string {
  return [
    frame('accepted', accepted),
    frame('retrieval', retrieval),
    frame('generating', generating),
    ...tokens.map((delta) => frame('token', { delta })),
    frame('done', done),
  ].join('');
}
