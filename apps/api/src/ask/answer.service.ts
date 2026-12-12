import { Inject, Injectable, Logger } from '@nestjs/common';
import { ApiError } from '../common/errors';
import { hashedClient } from '../common/logging';
import { APP_CONFIG, type AppConfig, type RetrievalConfig } from '../config';
import { MlClient } from '../search/ml.client';
import type { SearchResponse } from '../search/search.dto';
import {
  type AskErrorCode,
  type AskTimings,
  type DoneEvent,
  ERROR_MESSAGES,
  type ErrorEvent,
  type GeneratingEvent,
  type RetrievalEvent,
} from './ask.types';
import { type Counter, fitPassages } from './budget';
import { AskState } from './ask.state';
import { secondsToUtcMidnight } from './clock';
import { StoredAnswers } from './stored-answers';
import { LlmClient, LlmError, type LlamaTimings } from './llm.client';
import { AnswerStream, mapCitations, parseOutput } from './output';
import { PROMPT_VERSION, buildLlamaRequest } from './prompt';
import { gateThreshold } from './relevance-gate';
import { sanitizeForPrompt } from './sanitize';
import type { Ticket } from './lane';
import { Aborted, QueueTimeout } from './lane';

/** What both routes need to answer (the client's DTO never reaches this far). */
export interface AnswerInput {
  /** Normalized question text: the dataset text for questionId asks (PI-8). */
  question: string;
  questionId?: string;
  goldAnswer?: string;
  config: RetrievalConfig;
  k: number;
  /** Daily-cap key; null for /internal/answer (dev stack only, see ADR-041). */
  capKey: string | null;
  requestId: string;
  /** The admission ticket (lane G), released by run() after llm's stream has ended.
   * null for a stored-only ask, which never generates. */
  ticket: Ticket | null;
  /** The daily budget is used up and this dataset question has a stored answer for
   * this config and k (DOS-13 (4)): retrieve, then show it or refuse; never generate. */
  storedOnly?: boolean;
}

/** Events the SSE route forwards; /internal/answer ignores them. */
export interface AnswerSink {
  retrieval(e: RetrievalEvent): void;
  queued(position: number, etaS: number): void;
  generating(e: GeneratingEvent): void;
  token(delta: string): void;
}

export type AnswerResult =
  | { kind: 'done'; done: DoneEvent; build: string; log: AnswerLog }
  | { kind: 'error'; error: ErrorEvent; log: AnswerLog }
  | { kind: 'aborted'; log: AnswerLog };

/** Privacy-safe facts about one ask, for the log line and request_timing (PRIV-4): no
 * question, no answer, no raw output, no chunk ids. */
export interface AnswerLog {
  status: string;
  reachedSlot: boolean;
  timings: AskTimings;
  nPassages: number;
  nCitations: number;
  answerChars: number;
  outputChars?: number;
  invalidReason?: string;
  llmFailure?: string;
}

const emptyTimings = (): AskTimings => ({
  retrievalMs: null,
  queueMs: null,
  ttftMs: null,
  promptTokens: null,
  promptMs: null,
  promptTokS: null,
  genTokens: null,
  genMs: null,
  genTokS: null,
});

const round1 = (v: number) => Math.round(v * 10) / 10;

function applyLlamaTimings(t: AskTimings, l: LlamaTimings | null): void {
  if (!l) return;
  t.promptTokens = l.promptN;
  t.promptMs = round1(l.promptMs);
  t.promptTokS = round1(l.promptPerSecond);
  t.genTokens = l.predictedN;
  t.genMs = round1(l.predictedMs);
  t.genTokS = round1(l.predictedPerSecond);
}

/**
 * The one answer pipeline behind /api/ask and /internal/answer (EXP-11): retrieval,
 * prompt within the token budget, lane G, the llm stream, output validation. The SSE
 * route and the internal route differ only in what they do with the events.
 */
@Injectable()
export class AnswerService {
  private readonly logger = new Logger('Ask');

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly ml: MlClient,
    private readonly llm: LlmClient,
    private readonly state: AskState,
    private readonly stored: StoredAnswers,
  ) {}

  /** Exact token counter backed by llama-server (/tokenize, /apply-template). */
  counter(signal: AbortSignal): Counter {
    return {
      text: (s) => this.llm.countTokens(s, { special: false }, signal),
      prompt: async (messages) =>
        this.llm.countTokens(
          await this.llm.applyTemplate(messages, signal),
          { special: true },
          signal,
        ),
    };
  }

  /** Token count of the sanitized question (DOS-15), before admission. Counts llm
   * failures against the breaker like any other llm call. */
  async questionTokens(sanitized: string, signal?: AbortSignal): Promise<number> {
    try {
      return await this.llm.countTokens(sanitized, { special: false }, signal);
    } catch (err) {
      if (err instanceof LlmError && err.counts) this.state.breaker.recordFailure();
      throw err;
    }
  }

  async run(input: AnswerInput, sink: AnswerSink, signal: AbortSignal): Promise<AnswerResult> {
    const timings = emptyTimings();
    const log: AnswerLog = {
      status: 'started',
      reachedSlot: false,
      timings,
      nPassages: 0,
      nCitations: 0,
      answerChars: 0,
    };
    const fail = (code: AskErrorCode, retryAfterS?: number): AnswerResult => {
      log.status = code;
      const error: ErrorEvent = { code, message: ERROR_MESSAGES[code] };
      if (retryAfterS !== undefined) error.retryAfterS = retryAfterS;
      return { kind: 'error', error, log };
    };
    const aborted = (): AnswerResult => {
      log.status = signal.reason === 'deadline' ? 'timeout' : 'aborted';
      return signal.reason === 'deadline' ? fail('timeout') : { kind: 'aborted', log };
    };
    const finish = (outcome: DoneEvent['outcome'], extra: Partial<DoneEvent> = {}) => {
      log.status = outcome;
      const done: DoneEvent = {
        outcome,
        answer: '',
        citations: [],
        passagesInPrompt: [],
        timings,
        promptVersion: PROMPT_VERSION,
        ...extra,
      };
      if (input.goldAnswer !== undefined) done.gold = { answer: input.goldAnswer };
      return done;
    };
    /** The stored answer for this ask if its passages are the ones just retrieved. */
    const storedAnswer = (results: SearchResponse['results']): AnswerResult | null => {
      const m = this.stored.match(input.questionId, input.config, input.k, results);
      if (!m) return null;
      log.nPassages = m.passagesInPrompt.length;
      log.nCitations = m.citations.length;
      log.answerChars = [...m.answer].length;
      const { runId, configName, subset, generator, llamaBuild } = m.source;
      return {
        kind: 'done',
        done: finish('stored', {
          answer: m.answer,
          citations: m.citations,
          passagesInPrompt: m.passagesInPrompt,
          promptVersion: m.source.promptVersion,
          stored: { runId, configName, subset, generator, llamaBuild },
        }),
        build: llamaBuild,
        log,
      };
    };

    let streamStarted = false;
    try {
      // 1. Retrieval (lane M in ml-serve), before the slot: passages show while queued.
      let retrieved: SearchResponse;
      try {
        retrieved = await this.ml.retrieve(
          { query: input.question, config: input.config, k: input.k, questionId: input.questionId },
          input.requestId,
          signal,
        );
      } catch (err) {
        if (signal.aborted) return aborted();
        const retry = err instanceof ApiError ? err.retryAfterS : undefined;
        return fail('retrieval_unavailable', retry ?? 5);
      }
      timings.retrievalMs = retrieved.timingsMs.total ?? null;
      sink.retrieval({
        results: retrieved.results,
        timingsMs: retrieved.timingsMs,
        license: retrieved.license,
      });
      if (retrieved.results.length === 0) {
        return { kind: 'done', done: finish('no_passages'), build: '', log };
      }
      if (input.storedOnly) {
        // Budget used up (DOS-13 (4)): no generation. A stored answer only next to the
        // passages it was generated from; otherwise the refusal it would have had.
        return (
          storedAnswer(retrieved.results) ??
          fail('daily_budget_reached', secondsToUtcMidnight(this.state.clock.now()))
        );
      }

      // 2. Relevance gate, free text only (PI-6). Placeholder thresholds: off.
      const threshold = gateThreshold(
        this.config.ask.relevanceGate,
        input.config,
        input.questionId !== undefined,
      );
      if (threshold !== null && retrieved.results[0].score < threshold) {
        return { kind: 'done', done: finish('low_relevance'), build: '', log };
      }

      // 3. Prompt within the token budget, exact counts from the generator's vocab.
      const sanitized = sanitizeForPrompt(input.question);
      let fit: Awaited<ReturnType<typeof fitPassages>>;
      try {
        fit = await fitPassages(retrieved.results, sanitized, this.counter(signal));
      } catch (err) {
        if (signal.aborted) return aborted();
        if (err instanceof LlmError) {
          log.llmFailure = err.failure;
          if (err.counts) this.state.breaker.recordFailure();
        }
        return fail('generator_unavailable', this.state.breaker.remainingS() || 5);
      }
      log.nPassages = fit.passages.length;
      if (fit.passages.length === 0) {
        return { kind: 'done', done: finish('no_passages'), build: '', log };
      }
      const inPrompt = fit.passages.map((p) => p.chunkId);

      // 4. Lane G: wait for the single slot (FIFO, 45 s max), with queue positions.
      const queuedAt = this.state.clock.now();
      try {
        if (input.ticket === null) throw new Error('an ask that generates needs a lane ticket');
        await input.ticket.acquire(signal, (position, etaS) => sink.queued(position, etaS));
      } catch (err) {
        if (err instanceof QueueTimeout) {
          return fail(
            'queue_timeout',
            Math.max(1, Math.ceil(this.state.lane.estimateWaitMs() / 1000)),
          );
        }
        if (err instanceof Aborted || signal.aborted) return aborted();
        throw err;
      }
      timings.queueMs = this.state.clock.now() - queuedAt;

      // 5. At the slot: breaker (half-open probe = GET /health), then the daily caps.
      const gate = await this.state.breaker.check(() => this.llm.health());
      if (!gate.ok) return fail('generator_unavailable', gate.retryAfterS);
      if (input.capKey !== null) {
        const cap = this.state.caps.take(input.capKey);
        if (!cap.ok) {
          // The budget ran out while this ask waited: a stored answer if there is one.
          const s = cap.code === 'daily_budget_reached' ? storedAnswer(retrieved.results) : null;
          return s ?? fail(cap.code, cap.retryAfterS);
        }
        if (cap.exhausted) {
          // Once per UTC day, with hashed keys only (CFG-5, DOS-13 (6)).
          this.logger.warn({
            event: 'budget_exhausted',
            top: this.state.caps.top(5).map((t) => ({ client: hashedClient(t.key), n: t.count })),
          });
        }
      }
      log.reachedSlot = true;
      sink.generating({
        passagesInPrompt: inPrompt,
        truncated: fit.passages.filter((p) => p.truncated).map((p) => p.chunkId),
      });

      // 6. The llm stream. First-token deadline follows the prompt size (DOS-12(2)).
      const a = this.config.ask;
      const firstTokenMs = Math.max(
        a.firstTokenMinMs,
        (fit.promptTokens / a.ppFloorTokS) * 1000 + a.firstTokenMarginMs,
      );
      const firstToken = new AbortController();
      const ftTimer = setTimeout(() => firstToken.abort('first_token'), firstTokenMs);
      const genSignal = AbortSignal.any([signal, firstToken.signal]);
      const answer = new AnswerStream();
      let content = '';
      let finishReason = '';
      let build = '';
      const sentAt = this.state.clock.now();
      streamStarted = true;
      try {
        for await (const ev of this.llm.stream(
          buildLlamaRequest(fit.passages, sanitized),
          genSignal,
          a.llmIdleTimeoutMs,
        )) {
          if (ev.type === 'delta') {
            if (timings.ttftMs === null) {
              timings.ttftMs = this.state.clock.now() - sentAt;
              clearTimeout(ftTimer);
            }
            content += ev.content;
            const text = answer.push(ev.content);
            if (text) sink.token(text);
          } else if (ev.type === 'final') {
            finishReason = ev.finishReason;
            build = ev.build;
            applyLlamaTimings(timings, ev.timings);
          }
        }
        streamStarted = false; // ended normally: llama-server is done with it
      } catch (err) {
        if (err instanceof LlmError) {
          log.llmFailure = err.failure;
          if (err.counts) this.state.breaker.recordFailure();
          return fail('generator_unavailable', this.state.breaker.remainingS() || 5);
        }
        if (firstToken.signal.aborted && !signal.aborted) {
          // llama kept sending pings/progress but no token in time: our deadline, not an
          // llm failure (DOS-12(1)).
          return fail('timeout');
        }
        if (signal.aborted) return aborted();
        throw err;
      } finally {
        clearTimeout(ftTimer);
      }
      this.state.breaker.recordSuccess();

      // 7. Validate the output (PI-3, PI-7), map citations from our own passage list.
      log.outputChars = content.length;
      if (finishReason === 'length') return fail('truncated');
      const parsed = parseOutput(content, fit.passages.length);
      if (!parsed.ok) {
        log.invalidReason = parsed.reason;
        return fail('invalid_output');
      }
      const citations = mapCitations(parsed.citations, fit.passages);
      log.nCitations = citations.length;
      log.answerChars = [...parsed.answer].length;
      return {
        kind: 'done',
        done: finish('answered', {
          answer: parsed.answer,
          citations,
          passagesInPrompt: inPrompt,
        }),
        build,
        log,
      };
    } finally {
      // Lane G is released only after llama-server has let go of the request: after an
      // abort mid-stream, wait for requests_processing 0 (bounded), so the next ask never
      // queues inside llama-server (DOS-3, DOS-17).
      if (streamStarted) await this.drain();
      input.ticket?.release();
    }
  }

  private async drain(): Promise<void> {
    const until = this.state.clock.now() + this.config.ask.llmDrainMs;
    for (;;) {
      const n = await this.llm.requestsProcessing();
      if (n === 0 || n === null) return;
      if (this.state.clock.now() >= until) {
        this.logger.warn({ event: 'llm_drain_timeout' });
        return;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}
