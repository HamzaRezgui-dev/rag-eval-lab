import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A deterministic stand-in for llama-server (b13119 wire format, checked against the real
 * server on 2026-12-10): /health, /tokenize, /apply-template, /metrics and a streaming
 * /v1/chat/completions that sends headers at once, then progress chunks and `:` pings
 * during a scripted prompt phase, then one chunk per token, the final chunk with
 * finish_reason and llama's `timings`, then `data: [DONE]`.
 *
 * Like llama-server it cancels a request when the client goes away (after
 * `cancelDelayMs`, i.e. at its next check). It records every request and the highest
 * number of concurrent generations it ever saw.
 *
 * The same class runs as the `fake-llm` container for the browser e2e path
 * (test/fake-llm/server.ts, docker-compose.fake-llm.yml): there it listens on 0.0.0.0,
 * takes its key from the environment and picks a script per request (`pick`).
 */
export interface Script {
  /** The full model output, streamed in `tokens` pieces. */
  output: string;
  tokens?: number;
  /** Prompt phase before the first token; pings every pingMs meanwhile (0 = silent). */
  promptMs: number;
  pingMs: number;
  tokenMs: number;
  finishReason: 'stop' | 'length';
  /** 'http500' answers 500; 'reset' destroys the socket after the first token; 'error'
   * sends an error event; 'no_final' closes without the final chunk; 'hang' never
   * answers the headers. */
  fault?: 'http500' | 'reset' | 'error' | 'no_final' | 'hang';
  cancelDelayMs: number;
  healthy: boolean;
  /** The prompt phase also lasts until this settles (pings go on meanwhile), so a test
   * can keep a generation in the slot until it has seen what it waits for, instead of
   * racing a fixed promptMs against wall-clock time. */
  hold?: Promise<void>;
  /** /apply-template never answers; the request ends only when the caller aborts it
   * (an ask that is still counting its prompt, i.e. before the slot). */
  holdTemplate?: boolean;
  /** /tokenize answers only once this settles: the api's admission (which counts the
   * question's tokens before the stream opens) waits there. */
  holdTokenize?: Promise<void>;
}

export const DEFAULT_SCRIPT: Script = {
  output: '{"answer": "Ridley Scott", "citations": [2, 2, 1]}',
  tokens: 8,
  promptMs: 50,
  pingMs: 20,
  tokenMs: 5,
  finishReason: 'stop',
  cancelDelayMs: 30,
  healthy: true,
};

export const FAKE_KEY = 'fake-llama-key-0123456789abcdef0123';

/** Fake tokenizer: one token per 3 UTF-8 bytes (an emoji is 1+ tokens, like BPE). */
export const fakeTokens = (s: string) => Math.ceil(Buffer.byteLength(s, 'utf8') / 3);

export class FakeLlama {
  script: Script = { ...DEFAULT_SCRIPT };
  readonly completions: Record<string, unknown>[] = [];
  readonly tokenized: string[] = [];
  processing = 0;
  maxConcurrent = 0;
  cancelled = 0;
  private server!: Server;
  url = '';

  /**
   * @param key the bearer key every route except /health requires (as `--api-key`).
   * @param pick optional per-request overrides of `script`, from the chat request body.
   */
  constructor(
    readonly key: string = FAKE_KEY,
    readonly pick?: (body: Record<string, unknown>) => Partial<Script> | undefined,
  ) {}

  async start(port = 0, host = '127.0.0.1'): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(port, host, r));
    this.url = `http://${host}:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  reset(script: Partial<Script> = {}): void {
    this.script = { ...DEFAULT_SCRIPT, ...script };
    this.completions.length = 0;
    this.tokenized.length = 0;
    this.maxConcurrent = 0;
    this.cancelled = 0;
  }

  private async body(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/health') {
      return json(this.script.healthy ? 200 : 503, { status: this.script.healthy ? 'ok' : 'x' });
    }
    if (req.headers.authorization !== `Bearer ${this.key}`) {
      return json(401, { error: { message: 'Invalid API Key', code: 401 } });
    }
    if (req.url === '/metrics') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return void res.end(`llamacpp:requests_processing ${this.processing}\n`);
    }
    const body = await this.body(req);
    if (req.url === '/tokenize') {
      const content = String(body.content);
      this.tokenized.push(content);
      if (this.script.holdTokenize) await this.script.holdTokenize;
      return json(200, { tokens: Array.from({ length: fakeTokens(content) }, (_, i) => i) });
    }
    if (req.url === '/apply-template') {
      if (this.script.holdTemplate) return; // answered never; ends when the caller aborts
      const msgs = body.messages as { role: string; content: string }[];
      const prompt =
        msgs
          .map((m) => `<|start_of_role|>${m.role}<|end_of_role|>${m.content}<|end_of_text|>\n`)
          .join('') + '<|start_of_role|>assistant<|end_of_role|>';
      return json(200, { prompt });
    }
    if (req.url === '/v1/chat/completions') return this.complete(body, req, res);
    return json(404, { error: { code: 404 } });
  }

  private async complete(
    body: Record<string, unknown>,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    this.completions.push(body);
    const s: Script = { ...this.script, ...this.pick?.(body) };
    if (s.fault === 'http500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      return void res.end('{"error":{"code":500,"message":"boom"}}');
    }
    this.processing += 1;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.processing);
    let gone = false;
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      this.processing -= 1;
    };
    res.on('close', () => {
      if (res.writableFinished) return;
      gone = true;
      this.cancelled += 1;
      setTimeout(done, s.cancelDelayMs); // noticed at the next check, like llama-server
    });
    if (s.fault === 'hang') return; // never answers; the client must give up
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (d: string) => !gone && res.write(d);
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const chunk = (extra: object) =>
      `data: ${JSON.stringify({ choices: [{ finish_reason: null, index: 0, delta: {} }], ...extra })}\n\n`;

    send(chunk({ prompt_progress: { total: 100, cache: 0, processed: 0, time_ms: 0 } }));
    const started = Date.now();
    let held = s.hold === undefined;
    void s.hold?.then(() => (held = true));
    while ((Date.now() - started < s.promptMs || !held) && !gone) {
      // Silent phases wake every 50 ms too (sending nothing), so a cancelled request
      // leaves no long timer behind.
      const step = Math.max(1, Math.min(s.pingMs > 0 ? s.pingMs : 50, s.promptMs));
      await sleep(step);
      if (s.pingMs > 0) send(':\n\n');
    }
    if (gone) return;
    const n = Math.max(1, s.tokens ?? 8);
    const size = Math.ceil(s.output.length / n);
    for (let i = 0; i < s.output.length && !gone; i += size) {
      send(
        `data: ${JSON.stringify({
          choices: [
            { finish_reason: null, index: 0, delta: { content: s.output.slice(i, i + size) } },
          ],
        })}\n\n`,
      );
      if (s.fault === 'reset') {
        res.destroy();
        done();
        return;
      }
      await sleep(s.tokenMs);
    }
    if (gone) return;
    if (s.fault === 'error') {
      send('data: {"error":{"code":500,"message":"x"}}\n\n');
      res.end();
      return done();
    }
    if (s.fault !== 'no_final') {
      send(
        `data: ${JSON.stringify({
          choices: [{ finish_reason: s.finishReason, index: 0, delta: {} }],
          system_fingerprint: 'b13119-fake',
          timings: {
            cache_n: 7,
            prompt_n: 321,
            prompt_ms: 4012.5,
            prompt_per_second: 80.0,
            predicted_n: 19,
            predicted_ms: 1350.25,
            predicted_per_second: 14.07,
          },
        })}\n\n`,
      );
      send('data: [DONE]\n\n');
    }
    res.end();
    done();
  }
}
