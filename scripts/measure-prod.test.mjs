// node --test 'scripts/*.test.mjs'
// measure-prod.mjs against a fake web origin with the production limits' error codes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GAPS,
  MAX_ASKS,
  askSchedule,
  markdown,
  mergeReports,
  parseArgs,
  plannedAsks,
  runMeasure,
  stats,
  summarize,
  ttftRule,
} from './measure-prod.mjs';

const FAST = { askMs: 0, searchMs: 0 };
const quiet = () => {};
const sse = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const timings = (ttftMs) => ({
  retrievalMs: 20,
  queueMs: 0,
  ttftMs,
  promptTokens: 366,
  promptTokS: 40,
  genTokens: 17,
  genTokS: 8,
});

/** `ask(i, body)` answers ask number i: {done}, {error} or {status, code, retryAfter}. */
function fakeWeb({ ask = () => ({ done: 'answered' }), search = () => 200, llm = 'ok' } = {}) {
  const seen = { asks: [], searches: [], headers: [] };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const json = (status, value, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(value));
    };
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/health')
      return json(200, { status: 'ok', deps: { db: 'ok', ml: 'ok', llm } });
    if (url.pathname === '/api/questions') {
      const page = Number(url.searchParams.get('page'));
      const items = Array.from({ length: page > 3 ? 0 : 20 }, (_, i) => {
        const n = (page - 1) * 20 + i;
        return { id: String(n).padStart(24, '0'), text: `secret question ${n}`, type: 'bridge' };
      });
      return json(200, { items, page, total: 60 });
    }
    seen.headers.push(req.headers);
    if (url.pathname === '/api/search') {
      const b = JSON.parse(body);
      const status = search(seen.searches.push(b) - 1, b);
      if (status === 'reset') return req.socket.destroy();
      return status === 200
        ? json(200, { config: b.config, results: [{}], timingsMs: { total: 12 } })
        : json(status, { code: 'busy' }, { 'retry-after': '1' });
    }
    const b = JSON.parse(body);
    const r = ask(seen.asks.push(b) - 1, b);
    if (r.status) return json(r.status, { code: r.code }, { 'retry-after': String(r.retryAfter ?? 1) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse('accepted', {}));
    if (r.error) return res.end(sse('error', { code: r.error }));
    res.write(sse('token', { delta: 'secret answer' }));
    res.end(
      sse('done', {
        outcome: r.done,
        answer: 'secret answer',
        passagesInPrompt: [1, 2],
        timings: r.done === 'answered' ? timings(r.ttft ?? 1000 * b.k) : { retrievalMs: 20 },
      }),
    );
  });
  return { server, seen };
}

async function withFake(options, fn) {
  const { server, seen } = fakeWeb(options);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`, seen);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

test('the default plan stays inside the production limits', () => {
  const opts = parseArgs(['https://example.org']);
  assert.deepEqual(opts.ks, [3, 5]);
  assert.equal(plannedAsks(opts), 17);
  assert.ok(MAX_ASKS < 20, '20 generations per client per day');
  assert.ok(60_000 / GAPS.askMs < 4, '4 asks per minute');
  assert.ok(60_000 / GAPS.searchMs < 30, '30 searches per minute');
});

test('bad options are refused, including a plan over the daily cap', () => {
  assert.throws(() => parseArgs(['--n', '9']), /19 generations planned/);
  assert.throws(() => parseArgs(['--k', '6']), /1 to 5/);
  assert.throws(() => parseArgs(['--k', '3,3']), /distinct/);
  assert.throws(() => parseArgs(['--n', '1']), /from 2/);
  assert.throws(() => parseArgs(['--merge', 'one.json']), /two report files/);
  assert.throws(() => parseArgs(['--what']), /unknown option/);
  assert.throws(() => parseArgs(['--label', '--no-ask']), /needs a value/);
  assert.equal(parseArgs(['--n', '17', '--k', '3']).n, 17);
});

test('every question gets every k, never twice in a row', () => {
  for (const [ks, n] of [[[3, 5], 2], [[3, 5], 8], [[3, 5], 7], [[3], 5]]) {
    const s = askSchedule(ks, n);
    assert.equal(new Set(s.map((x) => `${x.q}/${x.k}`)).size, ks.length * n);
    for (let i = 1; i < s.length; i++) assert.notEqual(s[i].q, s[i - 1].q, `${ks} n ${n} at ${i}`);
  }
});

test('p95 is only given with enough samples', () => {
  assert.deepEqual(stats([3, 1, 2, null, undefined]), { n: 3, p50: 2, p95: null, min: 1, max: 3 });
  assert.equal(stats(Array.from({ length: 20 }, (_, i) => i + 1)).p95, 19);
  assert.deepEqual(stats([]), { n: 0, p50: null, p95: null, min: null, max: null });
});

test('a full run: warm-up left out, k_gen kept apart, no text in the report', async () => {
  await withFake({ ask: (i) => ({ done: 'answered', ttft: i === 0 ? 99_000 : undefined }) }, async (base, seen) => {
    const r = await runMeasure(parseArgs([base, '--n', '2', '--search-n', '2']), quiet, FAST);
    assert.equal(seen.asks.length, 5);
    assert.equal(seen.searches.length, 6);
    assert.equal(r.summary.ask.k3.ttftMs.n, 2);
    assert.equal(r.summary.ask.k3.ttftMs.max, 3000, 'the 99 s warm-up is not in the numbers');
    assert.equal(r.summary.ask.k5.ttftMs.p50, 5000);
    assert.equal(r.summary.search.hybrid.serverMs.p50, 12);
    assert.equal(r.stopped, null);
    assert.ok(!JSON.stringify(r).includes('secret'), 'question or answer text in the report');
    assert.match(r.ttftRule.verdict, /not applicable/);
    assert.match(markdown(r.summary), /\| 5 \| 2 \| 5000 \(5000 to 5000\) \| - \|/);
    assert.equal(new Set(seen.headers.map((h) => h['x-forwarded-for'])).size, 1, 'one client');
  });
});

test('stops at the daily limit instead of retrying', async () => {
  const ask = (i) => (i < 2 ? { done: 'answered' } : { status: 429, code: 'daily_limit' });
  await withFake({ ask }, async (base, seen) => {
    const r = await runMeasure(parseArgs([base, '--n', '4', '--no-search']), quiet, FAST);
    assert.equal(r.stopped, 'daily_limit');
    assert.equal(seen.asks.length, 3);
    assert.equal(r.summary.ask.k3.ttftMs.n, 1);
  });
});

test('a stored answer ends the run and is not a timing', async () => {
  await withFake({ ask: (i) => ({ done: i < 1 ? 'answered' : 'stored' }) }, async (base, seen) => {
    const r = await runMeasure(parseArgs([base, '--n', '3', '--no-search']), quiet, FAST);
    assert.equal(r.stopped, 'stored');
    assert.equal(seen.asks.length, 2);
    assert.equal(r.summary.ask.k3.ttftMs.n, 0);
  });
});

test('waits once when told to, and gives up after three failures', async () => {
  const busyOnce = (i) => (i === 1 ? { status: 503, code: 'busy' } : { done: 'answered' });
  await withFake({ ask: busyOnce }, async (base, seen) => {
    const r = await runMeasure(parseArgs([base, '--n', '2', '--k', '3', '--no-search']), quiet, FAST);
    assert.equal(seen.asks.length, 4);
    assert.equal(r.asks[0].retried, true);
    assert.equal(r.stopped, null);
  });
  const broken = (i) => (i === 0 ? { done: 'answered' } : { error: 'generator_unavailable' });
  await withFake({ ask: broken }, async (base, seen) => {
    const r = await runMeasure(parseArgs([base, '--n', '6', '--no-search']), quiet, FAST);
    assert.equal(r.stopped, '3 failures in a row');
    assert.equal(seen.asks.length, 4);
  });
});

test('failed searches are counted, not averaged', async () => {
  await withFake({ search: (_, b) => (b.config === 'fts' ? 500 : 200) }, async (base) => {
    const r = await runMeasure(parseArgs([base, '--no-ask', '--search-n', '2']), quiet, FAST);
    assert.equal(r.summary.search.fts.failed, 2);
    assert.equal(r.summary.search.fts.serverMs.n, 0);
    assert.equal(r.summary.search.dense.failed, 0);
  });
});

test('refuses to start when llm is down, sends nothing on a dry run', async () => {
  await withFake({ llm: 'down' }, async (base, seen) => {
    await assert.rejects(runMeasure(parseArgs([base]), quiet, FAST), /not ready.*llm down/);
    assert.equal(await runMeasure(parseArgs([base, '--dry-run']), quiet, FAST), null);
    assert.equal(seen.asks.length + seen.searches.length, 0);
  });
});

test('the TTFT rule gives a verdict only for a remote stack', () => {
  const at = (ms) => Array(8).fill({ k: 3, outcome: 'answered', timings: timings(ms) });
  assert.equal(ttftRule('https://example.org', at(15_000)).verdict, 'pass');
  assert.equal(ttftRule('https://example.org', at(15_001)).verdict, 'FAIL');
  assert.equal(ttftRule('https://example.org', []).verdict, 'not measured');
});

test('merge pools samples and refuses different runs', () => {
  const report = (label, ms) => ({
    tool: 'measure-prod/1',
    base: 'https://example.org',
    started: `2026-01-01T00:00:0${ms / 1000}Z`,
    label,
    settings: { config: 'dense', subset: 'dev2000' },
    searches: [],
    asks: [{ k: 3, outcome: 'answered', timings: timings(ms) }],
  });
  const m = mergeReports([report('idle', 1000), report('idle', 3000)]);
  assert.equal(m.summary.ask.k3.ttftMs.n, 2);
  assert.throws(() => mergeReports([report('idle', 1), report('load', 1)]), /cannot pool/);
  assert.throws(() => mergeReports([report('idle', 1), report('idle', 1)]), /given twice/);
});

test('the TTFT verdict counts timeouts, needs enough samples and uses the true median', () => {
  const rule = (asks) => ttftRule('https://example.org', asks);
  const ok = (ms) => ({ k: 3, outcome: 'answered', timings: timings(ms) });
  const late = { k: 3, outcome: 'timeout' };
  const r = rule([ok(12_000), ok(13_000), ok(13_500), late, late, late, late, late]);
  assert.equal(r.verdict, 'FAIL');
  assert.equal(r.p50, null);
  assert.match(r.rule, /8 asks, 5 timed out/);
  // Cut off while writing the answer: its first token was in time.
  assert.equal(rule(Array(8).fill({ ...late, clientFirstTokenMs: 9000 })).verdict, 'pass');
  assert.match(rule([ok(1000)]).verdict, /not enough samples \(1 of 8\)/);
  const even = [10, 11, 12, 14, 17, 18, 19, 20].map((s) => ok(s * 1000));
  assert.equal(rule(even).p50, 15_500);
  assert.equal(rule(even).verdict, 'FAIL');
});

test('a search without a response is a failed search, three in a row stop the run', async () => {
  await withFake({ search: (i) => (i === 4 ? 'reset' : 200) }, async (base) => {
    const r = await runMeasure(parseArgs([base, '--no-ask', '--search-n', '3']), quiet, FAST);
    assert.equal(r.searches.length, 9);
    assert.equal(r.searches[4].code, 'network_error');
    assert.equal(r.summary.search[r.searches[4].config].failed, 1);
    assert.equal(r.stopped, null);
  });
  await withFake({ search: () => 'reset' }, async (base, seen) => {
    const r = await runMeasure(parseArgs([base, '--search-n', '3']), quiet, FAST);
    assert.match(r.stopped, /3 searches in a row/);
    assert.equal(seen.asks.length, 0, 'no generation spent on a site that does not answer');
  });
});

test('an interrupted run keeps its records in the report file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'measure-'));
  const out = join(dir, 'r.json');
  await withFake({}, async (base) => {
    const script = fileURLToPath(new URL('./measure-prod.mjs', import.meta.url));
    const p = spawn(process.execPath, [script, base, '--no-ask', '--out', out], { stdio: 'ignore' });
    const exit = new Promise((r) => p.on('exit', r));
    const saved = () => {
      try {
        return JSON.parse(readFileSync(out, 'utf8'));
      } catch {
        return null;
      }
    };
    while (!saved()?.searches.length) await new Promise((r) => setTimeout(r, 50));
    p.kill('SIGINT');
    await exit;
    assert.equal(saved().stopped, 'interrupted');
    assert.equal(saved().searches[0].status, 200);
  });
  rmSync(dir, { recursive: true, force: true });
});

test('--merge takes files up to the next option, and refuses different prompts', () => {
  const o = parseArgs(['--merge', 'a.json', 'b.json', '--out', 'c.json']);
  assert.deepEqual([o.merge, o.out], [['a.json', 'b.json'], 'c.json']);
  const report = (n) => ({
    tool: 'measure-prod/1',
    base: 'https://example.org',
    started: `run ${n}`,
    label: null,
    settings: { config: 'dense', subset: 'dev2000' },
    searches: [],
    asks: [{ k: 3, outcome: 'answered', timings: timings(1), promptVersion: `v${n}` }],
  });
  assert.throws(() => mergeReports([report(1), report(2)]), /different prompts/);
});
