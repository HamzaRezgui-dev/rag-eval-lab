import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { request } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { AppModule } from '../src/app.module';
import { CLOCK, type Clock, systemClock } from '../src/ask/clock';
import { StoredAnswers, passageKey } from '../src/ask/stored-answers';
import { APP_CONFIG, type AppConfig, loadConfig } from '../src/config';
import { configureApp } from '../src/configure-app';
import { PG_POOL } from '../src/db/db.module';
import { QuestionsRepository } from '../src/questions/questions.repository';
import { FETCH, type FetchFn } from '../src/search/ml.client';
import { FAKE_KEY, type FakeLlama } from './fake-llama';

export const QID = '5a8b57f25542995d1e6f1371';
export const DATASET_TEXT = 'Were Scott Derrickson and Ed Wood of the same nationality?';

/** ml-serve stand-in: three passages; titles and texts can carry privacy markers. */
export function mlResults(marker = '') {
  return {
    config: 'dense',
    k: 3,
    results: [
      {
        chunkId: 70,
        rank: 1,
        score: 0.81,
        title: `Ridley Scott${marker}`,
        text: 'Sir Ridley Scott is an English film director. He was born in 1937.',
        sentences: ['Sir Ridley Scott is an English film director.', ' He was born in 1937.'],
      },
      {
        chunkId: 31,
        rank: 2,
        score: 0.77,
        title: 'Alien (film)',
        text: 'Alien is a 1979 science fiction horror film directed by Ridley Scott.',
        sentences: ['Alien is a 1979 science fiction horror film directed by Ridley Scott.'],
      },
      {
        chunkId: 12,
        rank: 3,
        score: 0.52,
        title: 'Prometheus',
        text: 'Prometheus is a 2012 film.',
        sentences: ['Prometheus is a 2012 film.'],
      },
    ],
    timingsMs: { embed: 12.1, dense: 3.3, total: 17.5 },
    license: { spdx: 'CC-BY-SA-4.0', attribution: 'HotpotQA ...' },
  };
}

export type MlMode = 'ok' | 'down' | 'empty' | 'low';

export interface Harness {
  app: NestExpressApplication;
  base: string;
  mlCalls: { body: Record<string, unknown> }[];
  /** low: the same passages with scores a hundred times smaller (relevance gate). */
  setMl: (mode: MlMode, marker?: string) => void;
  timingRows: unknown[][];
}

/**
 * Short timers where a test waits for them; the two llm deadlines (idle stream, first
 * token) stay longer than any test (Jest's 5 s), so only the tests of those rules, which
 * set their own, can trip them. The api and the fake share one event loop: with a 400 ms
 * idle timeout, one 0.5 s host stall (GC, a busy WSL VM after `docker compose down`)
 * fired the api's idle timer before it had read the fake's pending ping, and a normal
 * ask became generator_unavailable (lessons.md 2026-12-12, "the api e2e flake").
 */
export function testConfig(llm: FakeLlama, over: Partial<AppConfig['ask']> = {}): AppConfig {
  const base = loadConfig({ LIVE_CONFIGS: 'fts,dense,hybrid', LLM_API_KEY: FAKE_KEY });
  return {
    ...base,
    ask: {
      ...base.ask,
      llmUrl: llm.url,
      heartbeatMs: 100,
      askDeadlineMs: 6_000,
      maxWaitMs: 4_000,
      initialJobMs: 500,
      llmIdleTimeoutMs: 10_000,
      firstTokenMinMs: 10_000,
      ppFloorTokS: 100_000,
      firstTokenMarginMs: 0,
      breakerOpenMs: 800,
      llmDrainMs: 2_000,
      ...over,
    },
  };
}

/** A clock the test moves forward by hand (breaker open time, lane, caps); real time
 * keeps running underneath, so timers and sockets behave as usual. */
export interface TestClock extends Clock {
  advance(ms: number): void;
}

export function testClock(): TestClock {
  let offset = 0;
  return {
    now: () => Date.now() + offset,
    advance: (ms) => {
      offset += ms;
    },
  };
}

/** Stored answers for QID made from the passages the fake ml returns (in that order),
 * so a stored-only ask on the default ml mode matches; `cited` are passage numbers. */
export function testStoredAnswers(cited = [2, 1]): StoredAnswers {
  const inPrompt = mlResults().results.map((r) => passageKey(r.title, r.text));
  return new StoredAnswers({
    schema: 1,
    source: {
      runId: '00000000-0000-4000-8000-000000000001',
      configName: 'gen-dense-k3',
      subset: 'ci/test',
      config: 'dense',
      k: 3,
      promptVersion: '0123456789abcdef',
      codeVersion: 'test',
      llamaBuild: 'b0-stored',
      generator: 'test/model.gguf',
      report: 'test',
    },
    passageKey: 'sha256 hex of title + U+0000 + text',
    answers: { [QID]: { answer: 'No, both were American', inPrompt, cited } },
  });
}

export async function makeApp(
  config: AppConfig,
  opts: { logger?: boolean; clock?: Clock; stored?: StoredAnswers } = {},
): Promise<Harness> {
  const mlCalls: { body: Record<string, unknown> }[] = [];
  let mode: MlMode = 'ok';
  let marker = '';
  const fakeFetch: FetchFn = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/health')) {
      return Promise.resolve(new Response('{"status":"ok"}', { status: 200 }));
    }
    mlCalls.push({ body: JSON.parse(init?.body as string) as Record<string, unknown> });
    if (mode === 'down') {
      return Promise.reject(
        Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }),
      );
    }
    const body = mlResults(marker);
    if (mode === 'empty') body.results = [];
    if (mode === 'low') body.results = body.results.map((r) => ({ ...r, score: r.score / 100 }));
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  };
  const timingRows: unknown[][] = [];
  const fakePool = {
    query: (sql: string, params: unknown[]) => {
      if (sql.includes('request_timing')) timingRows.push([sql, params]);
      return Promise.resolve({ rows: [{ '?column?': 1 }] });
    },
    end: () => Promise.resolve(),
    on: () => undefined,
  };
  const fakeRepo = {
    list: () => Promise.resolve({ items: [], page: 1, total: 0 }),
    byId: (id: string) =>
      Promise.resolve(
        id === QID ? { id, text: DATASET_TEXT, type: 'comparison', answer: 'yes', gold: [] } : null,
      ),
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .overrideProvider(FETCH)
    .useValue(fakeFetch)
    .overrideProvider(PG_POOL)
    .useValue(fakePool)
    .overrideProvider(QuestionsRepository)
    .useValue(fakeRepo)
    .overrideProvider(CLOCK)
    .useValue(opts.clock ?? systemClock)
    .overrideProvider(StoredAnswers)
    .useValue(opts.stored ?? new StoredAnswers(null))
    .compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({
    bodyParser: false,
    logger: opts.logger ? undefined : false,
    bufferLogs: opts.logger,
  });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  const port = (app.getHttpServer().address() as AddressInfo).port;
  return {
    app,
    base: `http://127.0.0.1:${port}`,
    mlCalls,
    setMl: (m, mk = '') => {
      mode = m;
      marker = mk;
    },
    timingRows,
  };
}

export interface SseEvent {
  event: string;
  data: Record<string, unknown>;
  at: number;
}

export interface AskReply {
  status: number;
  headers: Headers;
  json?: Record<string, unknown>;
  events: SseEvent[];
  heartbeats: number;
  raw: string;
  /** ms from request start until the server closed the stream (EOF). */
  closedAfterMs: number;
}

let ipSeq = 0;
export const freshIp = () => `203.0.113.${(++ipSeq % 250) + 1}`;

/**
 * POSTs /api/ask and reads the stream like a browser (split on blank lines, JSON.parse
 * the data). `stopAfter` aborts the request once an event of that name arrived;
 * `onProgress` sees the reply after every event or heartbeat (to release a `hold`).
 */
export async function ask(
  base: string,
  body: unknown,
  opts: {
    ip?: string;
    stopAfter?: string;
    path?: string;
    headers?: Record<string, string>;
    onProgress?: (reply: AskReply) => void;
  } = {},
): Promise<AskReply> {
  const t0 = Date.now();
  const ctrl = new AbortController();
  const res = await fetch(`${base}${opts.path ?? '/api/ask'}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-client-ip': opts.ip ?? freshIp(),
      ...opts.headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal: ctrl.signal,
  });
  const reply: AskReply = {
    status: res.status,
    headers: res.headers,
    events: [],
    heartbeats: 0,
    raw: '',
    closedAfterMs: 0,
  };
  if (!(res.headers.get('content-type') ?? '').startsWith('text/event-stream')) {
    reply.json = (await res.json()) as Record<string, unknown>;
    reply.closedAfterMs = Date.now() - t0;
    return reply;
  }
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      const text = decoder.decode(chunk, { stream: true });
      reply.raw += text;
      buf += text;
      let idx: number;
      while ((idx = buf.search(/\r\n\r\n|\n\n|\r\r/)) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (block.startsWith(':')) {
          reply.heartbeats += 1;
          opts.onProgress?.(reply);
          continue;
        }
        const lines = block.split(/\r\n|\r|\n/);
        const event =
          lines
            .find((l) => l.startsWith('event:'))
            ?.slice(6)
            .trim() ?? 'message';
        const data = lines
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .join('\n');
        reply.events.push({
          event,
          data: JSON.parse(data) as Record<string, unknown>,
          at: Date.now() - t0,
        });
        opts.onProgress?.(reply);
        if (opts.stopAfter === event) {
          ctrl.abort();
          reply.closedAfterMs = Date.now() - t0;
          return reply;
        }
      }
    }
  } catch (err) {
    if (!ctrl.signal.aborted) throw err;
  }
  reply.closedAfterMs = Date.now() - t0;
  return reply;
}

export const names = (r: AskReply) => r.events.map((e) => e.event);

/** For `hold`: a prompt phase that ends only when api cancels the request. */
export const NEVER = new Promise<void>(() => undefined);

/** A promise with its resolve, for FakeLlama's `hold`. */
export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits until `cond` holds (polling), failing after `ms`. */
export async function until(cond: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await sleep(10);
  }
}

/**
 * Sends an ask on a socket of its own (no keep-alive pool), so the test can drop it at
 * any point, also before the api has answered anything. `leave()` destroys the client
 * socket and resolves once the api's end of that socket has closed: from then on the api
 * has had its chance to see the client go.
 */
export function rawAsk(
  h: Harness,
  body: unknown,
  opts: { ip?: string; path?: string; headers?: Record<string, string> } = {},
): { leave: () => Promise<void> } {
  const server = h.app.getHttpServer();
  let serverSide: Socket | undefined;
  const onConnection = (s: Socket) => {
    serverSide ??= s;
  };
  server.on('connection', onConnection);
  const url = new URL(`${h.base}${opts.path ?? '/api/ask'}`);
  const req = request({
    host: url.hostname,
    port: url.port,
    path: url.pathname,
    method: 'POST',
    agent: false,
    headers: {
      'content-type': 'application/json',
      'x-client-ip': opts.ip ?? freshIp(),
      ...opts.headers,
    },
  });
  req.on('error', () => undefined); // the test destroys it on purpose
  req.end(JSON.stringify(body));
  return {
    leave: async () => {
      await until(() => serverSide !== undefined);
      const side = serverSide as Socket;
      const closed = side.destroyed
        ? Promise.resolve()
        : new Promise<void>((r) => side.once('close', () => r()));
      req.destroy();
      await closed;
      server.off('connection', onConnection);
    },
  };
}
