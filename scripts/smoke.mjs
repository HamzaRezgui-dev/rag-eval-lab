#!/usr/bin/env node
// Post-deploy smoke test through the public origin (plan.md M5): health, one search, one
// ask. Node 24, no dependencies. Run from your own machine, never from the VPS:
//
//   node scripts/smoke.mjs https://rag-eval-lab.hamzabuilds.dev
//   node scripts/smoke.mjs http://127.0.0.1:3000            # local stack (`make up`)
//   node scripts/smoke.mjs --dry-run https://...            # print the plan, no network
//
// Options:
//   --question-id <id>  HotpotQA question used for search and ask (default: a ci question,
//                       also in dev2000-sized and full corpora; must be in the served one)
//   --no-ask            skip the ask (no generation used; llm may then be anything)
//   --timeout-s <n>     whole-ask deadline in seconds (default 150; the api caps at 120)
//
// The ask is one real generation: it counts against your IP's daily cap (20) and the
// global daily budget (500). On an https URL it also checks the HTTP -> HTTPS redirect
// and the HSTS header. Exit code 0 only if every check passed.
import { fileURLToPath } from 'node:url';

export const DEFAULT_QUESTION_ID = '5adde3a45542997545bbbdc2'; // comparison, gold: Delmer Daves, Jean-Pierre Jeunet

export function parseArgs(argv) {
  const opts = {
    base: 'http://127.0.0.1:3000',
    questionId: DEFAULT_QUESTION_ID,
    ask: true,
    dryRun: false,
    timeoutS: 150,
  };
  const args = [...argv];
  while (args.length) {
    const a = args.shift();
    if (a === '--no-ask') opts.ask = false;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--question-id') opts.questionId = String(args.shift() ?? '');
    else if (a === '--timeout-s') opts.timeoutS = Number(args.shift());
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else opts.base = a;
  }
  opts.base = opts.base.replace(/\/+$/, '');
  if (!/^https?:\/\/[^/]+$/.test(opts.base))
    throw new Error(`base must be an origin URL: ${opts.base}`);
  if (!/^[0-9a-f]{24}$/.test(opts.questionId))
    throw new Error('--question-id must be 24 hex characters');
  if (!(opts.timeoutS > 0)) throw new Error('--timeout-s must be a positive number');
  return opts;
}

const UA = { 'user-agent': 'rag-eval-lab-smoke/1' };

/** Parses complete SSE frames out of `buf`; returns [events, rest]. */
export function takeFrames(buf) {
  const events = [];
  let idx;
  while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
    const frame = buf.slice(0, idx);
    buf = buf.slice(idx + buf.slice(idx).match(/^\r?\n\r?\n/)[0].length);
    let name = 'message';
    const data = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith(':')) continue; // heartbeat comment
      if (line.startsWith('event:')) name = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (data.length || name !== 'message') events.push({ name, data: data.join('\n') });
  }
  return [events, buf];
}

async function getJson(url, timeoutMs) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { res, body, text };
}

async function postJson(url, payload, timeoutMs, accept = 'application/json') {
  return fetch(url, {
    method: 'POST',
    headers: { ...UA, 'content-type': 'application/json', accept },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Runs the checks; `log` gets one line per check. Returns {ok, checks}. */
export async function runSmoke(opts, log = console.log) {
  const checks = [];
  const record = (name, ok, detail) => {
    checks.push({ name, ok, detail });
    log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
    return ok;
  };
  const warn = (msg) => log(`warn ${msg}`);
  const { base, questionId } = opts;

  if (opts.dryRun) {
    const plan = [
      `GET  ${base}/healthz`,
      `GET  ${base}/, /search and /eval`,
      `GET  ${base}/api/health`,
      ...(base.startsWith('https://')
        ? [
            `GET  ${base.replace(/^https/, 'http')}/ (expects a redirect to https)`,
            `HSTS on ${base}/`,
          ]
        : []),
      `GET  ${base}/api/questions/${questionId}`,
      `POST ${base}/api/search {config: dense, k: 5, questionId}`,
      ...(opts.ask
        ? [`POST ${base}/api/ask {config: dense, k: 3, questionId} (one generation)`]
        : []),
    ];
    for (const p of plan) log(`plan ${p}`);
    return { ok: true, checks };
  }

  const step = async (name, fn) => {
    try {
      return await fn();
    } catch (err) {
      record(name, false, err?.name === 'TimeoutError' ? 'timed out' : String(err?.message ?? err));
      return undefined;
    }
  };

  // 1. Liveness of web.
  await step('web /healthz', async () => {
    const { res } = await getJson(`${base}/healthz`, 10_000);
    record('web /healthz', res.status === 200, `HTTP ${res.status}`);
  });

  // The pages themselves: /healthz says nothing about them.
  for (const path of ['/', '/search', '/eval']) {
    await step(`page ${path}`, async () => {
      const { res } = await getJson(`${base}${path}`, 10_000);
      const type = res.headers.get('content-type') ?? '';
      record(
        `page ${path}`,
        res.status === 200 && type.startsWith('text/html'),
        `HTTP ${res.status}`,
      );
    });
  }

  // 2. Readiness through web -> api (db, ml, llm as the api sees them).
  await step('api /api/health', async () => {
    const { res, body } = await getJson(`${base}/api/health`, 10_000);
    const deps = body?.deps ?? {};
    const llmOk = opts.ask ? deps.llm === 'ok' : true;
    record(
      'api /api/health',
      res.status === 200 && body?.status === 'ok' && deps.db === 'ok' && deps.ml === 'ok' && llmOk,
      `HTTP ${res.status}, db ${deps.db}, ml ${deps.ml}, llm ${deps.llm}`,
    );
  });

  // 3. TLS details on a public URL.
  if (base.startsWith('https://')) {
    await step('http redirects to https', async () => {
      const res = await fetch(`${base.replace(/^https/, 'http')}/`, {
        headers: UA,
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      const loc = res.headers.get('location') ?? '';
      record(
        'http redirects to https',
        [301, 302, 307, 308].includes(res.status) && loc.startsWith('https://'),
        `HTTP ${res.status} -> ${loc || '(no location)'}`,
      );
    });
    await step('HSTS header', async () => {
      const res = await fetch(`${base}/`, { headers: UA, signal: AbortSignal.timeout(10_000) });
      const hsts = res.headers.get('strict-transport-security');
      record(
        'HSTS header',
        res.status === 200 && /max-age=\d+/.test(hsts ?? ''),
        hsts ?? 'missing',
      );
    });
  }

  // 4. The question (it must be in the served corpus).
  const question = await step('question lookup', async () => {
    const { res, body } = await getJson(`${base}/api/questions/${questionId}`, 10_000);
    const ok = res.status === 200 && typeof body?.text === 'string' && body.text.length > 0;
    record('question lookup', ok, `HTTP ${res.status}${ok ? `, "${body.text}"` : ''}`);
    return ok ? body.text : undefined;
  });
  if (!question) return { ok: false, checks };

  // 5. One dense search.
  await step('dense search', async () => {
    const t0 = performance.now();
    const res = await postJson(
      `${base}/api/search`,
      {
        question,
        config: 'dense',
        k: 5,
        questionId,
      },
      15_000,
    );
    const body = await res.json().catch(() => null);
    const ms = Math.round(performance.now() - t0);
    const results = Array.isArray(body?.results) ? body.results : [];
    const gold = results.filter((r) => r?.gold?.isGold).length;
    record(
      'dense search',
      res.status === 200 && body?.config === 'dense' && results.length === 5 && gold >= 1,
      `HTTP ${res.status}, ${results.length} results, ${gold} gold, ${ms} ms at the client, ` +
        `timings ${JSON.stringify(body?.timingsMs ?? null)}`,
    );
  });

  // 6. One ask, streamed.
  if (opts.ask) {
    await step('ask', async () => {
      const t0 = performance.now();
      const res = await postJson(
        `${base}/api/ask`,
        { question, config: 'dense', k: 3, questionId },
        opts.timeoutS * 1000,
        'text/event-stream',
      );
      const type = res.headers.get('content-type') ?? '';
      if (res.status !== 200 || !type.startsWith('text/event-stream')) {
        const text = await res.text().catch(() => '');
        let code = '';
        try {
          code = JSON.parse(text)?.code ?? '';
        } catch {
          /* not JSON */
        }
        record('ask', false, `HTTP ${res.status} ${code || type}`);
        return;
      }
      const names = [];
      let done = null;
      let error = null;
      let ttftMs = null;
      let tokens = 0;
      let reads = 0;
      let tokenReads = 0;
      let buf = '';
      const decoder = new TextDecoder();
      for await (const chunk of res.body) {
        reads++;
        buf += decoder.decode(chunk, { stream: true });
        const [events, rest] = takeFrames(buf);
        buf = rest;
        let sawToken = false;
        for (const ev of events) {
          names.push(ev.name);
          if (ev.name === 'token') {
            tokens++;
            sawToken = true;
            ttftMs ??= Math.round(performance.now() - t0);
          } else if (ev.name === 'done') done = JSON.parse(ev.data);
          else if (ev.name === 'error') error = JSON.parse(ev.data);
        }
        if (sawToken) tokenReads++;
      }
      const totalMs = Math.round(performance.now() - t0);
      const order =
        names[0] === 'accepted' &&
        names.includes('retrieval') &&
        names.indexOf('retrieval') < names.length - 1;
      if (error) {
        record('ask', false, `error event ${error.code} after ${totalMs} ms`);
        return;
      }
      const outcomeOk = ['answered', 'stored'].includes(done?.outcome);
      const answerOk = typeof done?.answer === 'string' && done.answer.trim().length > 0;
      record(
        'ask',
        order && outcomeOk && answerOk,
        `outcome ${done?.outcome ?? 'none'}, answer "${String(done?.answer ?? '').slice(0, 80)}", ` +
          `gold "${done?.gold?.answer ?? '-'}", citations ${JSON.stringify(done?.citations ?? [])}, ` +
          `${tokens} token events in ${tokenReads} reads, TTFT ${ttftMs ?? '-'} ms, total ${totalMs} ms, ` +
          `llama timings ${JSON.stringify(done?.timings ?? null)}`,
      );
      if (!order) warn(`unexpected event order: ${names.join(' ')}`);
      // Several tokens that all arrived in one read: something between the api and this
      // client buffered the stream (Next.js, Traefik compression, a proxy). See deploy.md.
      if (done?.outcome === 'answered' && tokens >= 3 && tokenReads <= 1) {
        warn('all token events arrived in one read: the stream looks buffered');
      }
    });
  }

  const ok = checks.length > 0 && checks.every((c) => c.ok);
  log(ok ? `smoke: all ${checks.length} checks passed` : 'smoke: FAILED');
  return { ok, checks };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`smoke: ${err.message}`);
    process.exit(2);
  }
  const { ok } = await runSmoke(opts);
  process.exitCode = ok ? 0 : 1;
}
