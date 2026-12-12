import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config';
import type { ChatMessage } from './prompt';

export const LLM_FETCH = Symbol('LLM_FETCH');
export type FetchFn = typeof fetch;

/**
 * Why a generation call failed, and whether it says something about llm's health
 * (threat model DOS-12). Only `counts: true` errors feed the circuit breaker.
 */
export type LlmFailure =
  | 'unavailable' // connect refused/reset, DNS, socket closed: counts
  | 'server_error' // HTTP 5xx, 401/403 (key mismatch), error event mid-stream: counts
  | 'stalled' // no byte (token, progress or SSE ping) within the idle timeout: counts
  | 'ended_early' // stream closed without its final chunk: counts
  | 'bad_request'; // 4xx caused by our request (e.g. prompt too long): does not count

export class LlmError extends Error {
  constructor(
    public readonly failure: LlmFailure,
    public readonly status?: number,
  ) {
    super(failure);
  }

  get counts(): boolean {
    return this.failure !== 'bad_request';
  }
}

/** llama-server's own timings from the final chunk (never computed by us). */
export interface LlamaTimings {
  promptN: number;
  promptMs: number;
  promptPerSecond: number;
  predictedN: number;
  predictedMs: number;
  predictedPerSecond: number;
  /** Prefix-reused tokens; internal only (PRIV-5: never in public timings). */
  cacheN: number;
}

export type LlmEvent =
  | { type: 'progress'; processed: number; total: number }
  | { type: 'ping' }
  | { type: 'delta'; content: string }
  | {
      type: 'final';
      finishReason: string;
      timings: LlamaTimings | null;
      /** e.g. "b13119-d26407674": the llama.cpp build that answered. */
      build: string;
    };

const MAX_FRAME_BUFFER = 1 << 20;

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function timingsOf(t: unknown): LlamaTimings | null {
  if (typeof t !== 'object' || t === null) return null;
  const r = t as Record<string, unknown>;
  return {
    promptN: num(r.prompt_n),
    promptMs: num(r.prompt_ms),
    promptPerSecond: num(r.prompt_per_second),
    predictedN: num(r.predicted_n),
    predictedMs: num(r.predicted_ms),
    predictedPerSecond: num(r.predicted_per_second),
    cacheN: num(r.cache_n),
  };
}

/** Parses one SSE frame from llama-server into events (unknown shapes are ignored). */
export function parseLlamaFrame(frame: string): LlmEvent[] | 'done' | { error: true } {
  const lines = frame.split(/\r\n|\r|\n/);
  const data: string[] = [];
  let comment = false;
  for (const line of lines) {
    if (line.startsWith(':')) comment = true;
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    else if (line.startsWith('error:')) return { error: true };
  }
  if (data.length === 0) return comment ? [{ type: 'ping' }] : [];
  const payload = data.join('\n');
  if (payload === '[DONE]') return 'done';
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return { error: true };
  }
  if (json.error !== undefined) return { error: true };
  const out: LlmEvent[] = [];
  const progress = json.prompt_progress as Record<string, unknown> | undefined;
  if (progress) {
    out.push({ type: 'progress', processed: num(progress.processed), total: num(progress.total) });
  }
  const choice = Array.isArray(json.choices)
    ? (json.choices[0] as Record<string, unknown> | undefined)
    : undefined;
  const delta = choice?.delta as Record<string, unknown> | undefined;
  if (typeof delta?.content === 'string' && delta.content.length > 0) {
    out.push({ type: 'delta', content: delta.content });
  }
  if (typeof choice?.finish_reason === 'string') {
    out.push({
      type: 'final',
      finishReason: choice.finish_reason,
      timings: timingsOf(json.timings),
      build: typeof json.system_fingerprint === 'string' ? json.system_fingerprint : '',
    });
  }
  return out;
}

function isAbort(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

@Injectable()
export class LlmClient {
  private readonly url: string;
  private readonly auth: Record<string, string>;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LLM_FETCH) private readonly fetchFn: FetchFn,
  ) {
    this.url = config.ask.llmUrl;
    // The key never appears in logs: pino serializers log no headers (CFG-6).
    this.auth = { authorization: `Bearer ${config.ask.llmApiKey}` };
  }

  private signal(outer?: AbortSignal): AbortSignal {
    const t = AbortSignal.timeout(this.config.ask.llmCallTimeoutMs);
    return outer ? AbortSignal.any([outer, t]) : t;
  }

  /** A small JSON call; transport errors and 5xx/401 count as llm failures. */
  private async call(path: string, body: unknown, outer?: AbortSignal): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.url}${path}`, {
        method: 'POST',
        headers: { ...this.auth, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: this.signal(outer),
      });
    } catch (err) {
      if (outer?.aborted) throw err;
      throw new LlmError(isAbort(err) ? 'stalled' : 'unavailable');
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new LlmError(
        res.status >= 500 || res.status === 401 || res.status === 403
          ? 'server_error'
          : 'bad_request',
        res.status,
      );
    }
    return res.json();
  }

  /** Exact token count with the generator's own vocab (/tokenize runs on llama-server's
   * HTTP thread, not in the slot). */
  async countTokens(
    content: string,
    opts: { special: boolean },
    outer?: AbortSignal,
  ): Promise<number> {
    const body = await this.call(
      '/tokenize',
      { content, add_special: opts.special, parse_special: opts.special },
      outer,
    );
    const tokens = (body as { tokens?: unknown }).tokens;
    if (!Array.isArray(tokens)) throw new LlmError('server_error');
    return tokens.length;
  }

  /** The prompt string llama-server builds from these messages (its Jinja template). */
  async applyTemplate(messages: ChatMessage[], outer?: AbortSignal): Promise<string> {
    const body = await this.call('/apply-template', { messages }, outer);
    const prompt = (body as { prompt?: unknown }).prompt;
    if (typeof prompt !== 'string') throw new LlmError('server_error');
    return prompt;
  }

  /** GET /health (public on llama-server even with a key). */
  async health(): Promise<boolean> {
    try {
      const res = await this.fetchFn(`${this.url}/health`, { signal: this.signal() });
      await res.body?.cancel().catch(() => undefined);
      return res.status === 200;
    } catch {
      return false;
    }
  }

  /** llamacpp:requests_processing from /metrics; null if unknown. */
  async requestsProcessing(): Promise<number | null> {
    try {
      const res = await this.fetchFn(`${this.url}/metrics`, {
        headers: this.auth,
        signal: this.signal(),
      });
      if (!res.ok) return null;
      const m = /^llamacpp:requests_processing\s+([0-9.]+)/m.exec(await res.text());
      return m ? Number(m[1]) : null;
    } catch {
      return null;
    }
  }

  /**
   * Streams one chat completion. Every received byte (token, progress chunk or SSE ping)
   * resets the idle timer; silence beyond idleMs is a stall (counts). Aborting `signal`
   * closes the connection, which llama-server notices at its next check and cancels the
   * task (DOS-17). Throws LlmError, or the abort reason's error if `signal` aborted.
   */
  async *stream(body: object, signal: AbortSignal, idleMs: number): AsyncGenerator<LlmEvent> {
    const idle = new AbortController();
    let idleTimer: NodeJS.Timeout | undefined;
    const arm = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => idle.abort(), idleMs);
    };
    const combined = AbortSignal.any([signal, idle.signal]);
    arm();
    let res: Response;
    try {
      res = await this.fetchFn(`${this.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { ...this.auth, 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify(body),
        signal: combined,
      });
    } catch (err) {
      clearTimeout(idleTimer);
      if (signal.aborted) throw err;
      throw new LlmError(idle.signal.aborted ? 'stalled' : 'unavailable');
    }
    if (res.status !== 200 || !res.body) {
      clearTimeout(idleTimer);
      await res.body?.cancel().catch(() => undefined);
      throw new LlmError(
        res.status >= 500 || res.status === 401 || res.status === 403
          ? 'server_error'
          : 'bad_request',
        res.status,
      );
    }
    const reader = res.body.getReader();
    // A body that ignores the abort signal must not hang the read: cancel it ourselves.
    const cancel = () => void reader.cancel().catch(() => undefined);
    combined.addEventListener('abort', cancel, { once: true });
    const decoder = new TextDecoder();
    let buf = '';
    let sawFinal = false;
    try {
      for (;;) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch (err) {
          if (signal.aborted) throw err;
          throw new LlmError(idle.signal.aborted ? 'stalled' : 'unavailable');
        }
        if (idle.signal.aborted && !signal.aborted) throw new LlmError('stalled');
        if (chunk.done) break;
        arm();
        buf += decoder.decode(chunk.value, { stream: true });
        if (buf.length > MAX_FRAME_BUFFER) throw new LlmError('server_error');
        let m: RegExpExecArray | null;
        const sep = /\r\n\r\n|\n\n|\r\r/g;
        let start = 0;
        while ((m = sep.exec(buf)) !== null) {
          const frame = buf.slice(start, m.index);
          start = m.index + m[0].length;
          const parsed = parseLlamaFrame(frame);
          if (parsed === 'done') {
            if (!sawFinal) throw new LlmError('ended_early');
            return;
          }
          if ('error' in parsed) throw new LlmError('server_error');
          for (const ev of parsed) {
            if (ev.type === 'final') sawFinal = true;
            yield ev;
          }
        }
        buf = buf.slice(start);
      }
      if (signal.aborted)
        throw signal.reason instanceof Error ? signal.reason : new Error('aborted');
      if (!sawFinal) throw new LlmError('ended_early');
    } finally {
      clearTimeout(idleTimer);
      combined.removeEventListener('abort', cancel);
      await reader.cancel().catch(() => undefined);
    }
  }
}
