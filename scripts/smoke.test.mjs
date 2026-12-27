// node --test 'scripts/*.test.mjs'
// The smoke script against a fake web origin (same routes and shapes as apps/web's proxy
// and the api): the happy path, and each failure it must report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DEFAULT_QUESTION_ID, parseArgs, runSmoke, takeFrames } from './smoke.mjs';

const QID = DEFAULT_QUESTION_ID;
const sse = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeWeb(overrides = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    calls.push({ method: req.method, url: req.url, headers: req.headers, body });
    const o = overrides[`${req.method} ${req.url}`];
    if (o) return o(req, res, body);
    const json = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (req.url === '/healthz') return json(200, { status: 'ok' });
    if (['/', '/search', '/eval'].includes(req.url)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html>');
    }
    if (req.url === '/api/health') {
      return json(200, { status: 'ok', deps: { db: 'ok', ml: 'ok', llm: 'ok' } });
    }
    if (req.url === `/api/questions/${QID}`) {
      return json(200, {
        id: QID,
        text: 'Are both Delmer Daves and Jean-Pierre Jeunet film directors?',
      });
    }
    if (req.method === 'POST' && req.url === '/api/search') {
      const results = Array.from({ length: 5 }, (_, i) => ({
        rank: i + 1,
        title: `t${i}`,
        gold: { isGold: i < 2 },
      }));
      return json(200, { config: 'dense', results, timingsMs: { embed: 4, search: 3 } });
    }
    if (req.method === 'POST' && req.url === '/api/ask') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(sse('accepted', { requestId: 'r', config: 'dense', k: 3 }));
      res.write(sse('retrieval', { results: [] }));
      res.write(': hb\n\n');
      for (const delta of ['{"ans', 'wer": "yes"', ', "citations": [1]}']) {
        await sleep(15);
        res.write(sse('token', { delta }));
      }
      res.end(
        sse('done', {
          outcome: 'answered',
          answer: 'yes',
          citations: [11],
          passagesInPrompt: [11, 12, 13],
          gold: { answer: 'yes' },
          timings: { ttftMs: 40 },
          promptVersion: 'v1',
        }),
      );
      return;
    }
    json(404, { code: 'not_found' });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({ base, calls, close: () => new Promise((r) => server.close(r)) });
    }),
  );
}

async function run(overrides, extra = {}) {
  const web = await fakeWeb(overrides);
  const lines = [];
  try {
    const result = await runSmoke({ ...parseArgs([web.base]), ...extra }, (l) => lines.push(l));
    return { ...result, lines, calls: web.calls };
  } finally {
    await web.close();
  }
}

test('happy path: health, question, search, ask', async () => {
  const r = await run({});
  assert.equal(r.ok, true, r.lines.join('\n'));
  assert.deepEqual(
    r.checks.map((c) => c.name),
    [
      'web /healthz',
      'page /',
      'page /search',
      'page /eval',
      'api /api/health',
      'question lookup',
      'dense search',
      'ask',
    ],
  );
  const ask = r.calls.find((c) => c.url === '/api/ask');
  assert.equal(ask.headers['content-type'], 'application/json');
  assert.equal(ask.headers.origin, undefined); // web's CSRF check allows a missing Origin
  assert.deepEqual(JSON.parse(ask.body), {
    question: 'Are both Delmer Daves and Jean-Pierre Jeunet film directors?',
    config: 'dense',
    k: 3,
    questionId: QID,
  });
  assert.match(
    r.lines.find((l) => l.includes(' ask:')),
    /3 token events in 3 reads/,
  );
  assert.ok(!r.lines.some((l) => l.startsWith('warn')));
});

test('--no-ask makes no ask request and ignores the llm state', async () => {
  const r = await run(
    {
      'GET /api/health': (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ status: 'ok', deps: { db: 'ok', ml: 'ok', llm: 'not_configured' } }),
        );
      },
    },
    { ask: false },
  );
  assert.equal(r.ok, true, r.lines.join('\n'));
  assert.ok(!r.calls.some((c) => c.url === '/api/ask'));
});

test('fails when a page is missing', async () => {
  const r = await run({
    'GET /search': (req, res) => {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end();
    },
  });
  assert.equal(r.ok, false);
  assert.match(r.lines.join('\n'), /FAIL page \/search: HTTP 404/);
});

test('fails when llm is not ok and an ask is planned', async () => {
  const r = await run({
    'GET /api/health': (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', deps: { db: 'ok', ml: 'ok', llm: 'down' } }));
    },
  });
  assert.equal(r.ok, false);
  assert.match(r.lines.join('\n'), /FAIL api \/api\/health: HTTP 200, db ok, ml ok, llm down/);
});

test('fails when the search finds no gold passage', async () => {
  const r = await run({
    'POST /api/search': (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const results = Array.from({ length: 5 }, (_, i) => ({
        rank: i + 1,
        gold: { isGold: false },
      }));
      res.end(JSON.stringify({ config: 'dense', results, timingsMs: {} }));
    },
  });
  assert.equal(r.ok, false);
  assert.match(r.lines.join('\n'), /FAIL dense search: HTTP 200, 5 results, 0 gold/);
});

test('reports a refused ask (429 daily_limit) and an error event', async () => {
  const refused = await run({
    'POST /api/ask': (req, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3600' });
      res.end(JSON.stringify({ code: 'daily_limit', message: 'x' }));
    },
  });
  assert.equal(refused.ok, false);
  assert.match(refused.lines.join('\n'), /FAIL ask: HTTP 429 daily_limit/);

  const errored = await run({
    'POST /api/ask': (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse('accepted', {}));
      res.write(sse('retrieval', {}));
      res.end(sse('error', { code: 'generator_unavailable', message: 'x' }));
    },
  });
  assert.equal(errored.ok, false);
  assert.match(errored.lines.join('\n'), /FAIL ask: error event generator_unavailable/);
});

test('warns when every token arrives in one read (buffered stream)', async () => {
  const r = await run({
    'POST /api/ask': (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        sse('accepted', {}) +
          sse('retrieval', {}) +
          sse('token', { delta: 'a' }) +
          sse('token', { delta: 'b' }) +
          sse('token', { delta: 'c' }) +
          sse('done', { outcome: 'answered', answer: 'abc', citations: [] }),
      );
    },
  });
  assert.equal(r.ok, true, r.lines.join('\n'));
  assert.ok(
    r.lines.some(
      (l) => l === 'warn all token events arrived in one read: the stream looks buffered',
    ),
  );
});

test('a stored answer (daily budget used up) passes', async () => {
  const r = await run({
    'POST /api/ask': (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        sse('accepted', {}) +
          sse('retrieval', {}) +
          sse('done', { outcome: 'stored', answer: 'yes', citations: [1] }),
      );
    },
  });
  assert.equal(r.ok, true, r.lines.join('\n'));
});

test('a server that is down fails every check without throwing', async () => {
  const lines = [];
  const r = await runSmoke({ ...parseArgs(['http://127.0.0.1:9']), ask: true }, (l) =>
    lines.push(l),
  );
  assert.equal(r.ok, false);
  assert.ok(lines.some((l) => l.startsWith('FAIL web /healthz')));
});

test('dry run makes no request', async () => {
  const web = await fakeWeb();
  const lines = [];
  try {
    const r = await runSmoke({ ...parseArgs([web.base, '--dry-run']) }, (l) => lines.push(l));
    assert.equal(r.ok, true);
    assert.equal(web.calls.length, 0);
    assert.equal(lines.filter((l) => l.startsWith('plan ')).length, 6);
  } finally {
    await web.close();
  }
  const https = [];
  await runSmoke(parseArgs(['https://example.invalid', '--dry-run', '--no-ask']), (l) =>
    https.push(l),
  );
  assert.ok(https.some((l) => l.includes('redirect to https')));
  assert.ok(!https.some((l) => l.includes('/api/ask')));
});

test('argument parsing', () => {
  assert.equal(parseArgs(['https://a.example/']).base, 'https://a.example');
  assert.throws(() => parseArgs(['https://a.example/path']), /origin URL/);
  assert.throws(() => parseArgs(['--question-id', 'nope']), /24 hex/);
  assert.throws(() => parseArgs(['--bogus']), /unknown option/);
  assert.equal(parseArgs(['--question-id', 'a'.repeat(24)]).questionId, 'a'.repeat(24));
});

test('SSE frames split at any byte boundary', () => {
  const text =
    sse('accepted', { a: 1 }) + ': hb\n\n' + sse('token', { delta: 'x\ny' }) + 'event: do';
  for (let cut = 0; cut <= text.length; cut++) {
    const [first, rest] = takeFrames(text.slice(0, cut));
    const [second, tail] = takeFrames(rest + text.slice(cut));
    const all = [...first, ...second];
    assert.deepEqual(
      all.map((e) => e.name),
      ['accepted', 'token'],
      `cut ${cut}`,
    );
    assert.equal(JSON.parse(all[1].data).delta, 'x\ny');
    assert.equal(tail, 'event: do');
  }
});
