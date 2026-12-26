#!/usr/bin/env node
// Latency measurement of a deployed stack through its public origin (plan.md M5, ADR-054):
// retrieval ms per config, then TTFT, prompt tok/s and generation tok/s at k_gen 3 and 5.
// Node 24, no dependencies. Run it from your own machine, not from the VPS:
//
//   node scripts/measure-prod.mjs https://rag-eval-lab.hamzabuilds.dev --label idle --out idle.json
//   node scripts/measure-prod.mjs --dry-run https://...             # print the plan, no network
//   node scripts/measure-prod.mjs --merge day1.json day2.json       # pool several reports
//
// Options:
//   --k <list>        k_gen values (default 3,5; /api/ask accepts 1 to 5)
//   --n <n>           asks per k_gen (default 8, at least 2)
//   --search-n <n>    searches per config (default 20); --no-search skips them
//   --no-ask          no generation at all
//   --config <name>   retrieval config of the asks (default dense)
//   --subset <name>   served corpus (default dev2000)
//   --offset <n>      skip the first n dataset questions (other questions on another day)
//   --label <text>    stored in the report, e.g. "idle" or "search load 3 rps"
//   --out <file>      JSON report (no question or answer text in it)
//
// It behaves like one visitor and stays inside the production limits (4 asks a minute, 20
// generations a day per client, 30 searches a minute): it paces itself, refuses a plan of
// more than MAX_ASKS generations, and stops at the first daily limit. measure-ask.mjs is the
// other tool: it runs on a local stack only, where it can pose as many clients.
//
// The timings are the server's own (done.timings: llama-server's rates, the api's TTFT from
// sending the request to the first token), so your home connection does not change them.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { takeFrames } from './smoke.mjs';

/** One day's asks of this script: the cap is 20, two are left for the smoke test and you. */
export const MAX_ASKS = 18;
export const SEARCH_CONFIGS = ['fts', 'dense', 'hybrid'];
/** 16 s between ask starts is 3.75 a minute (limit 4); 2.5 s between searches is 24 (limit 30). */
export const GAPS = { askMs: 16_000, searchMs: 2_500 };
/** Below this many samples a p95 would just be the maximum, so it is not printed. */
export const MIN_FOR_P95 = 20;
const MIN_FOR_VERDICT = 8; // the default --n
/** ADR-028: change the generator if VPS TTFT p50 at k_gen 3 is above this. */
export const TTFT_RULE_MS = 15_000;

const STOP_CODES = ['daily_limit', 'daily_budget_reached', 'ask_disabled'];
const WAIT_CODES = ['rate_limited', 'busy', 'ask_in_progress'];
const TIMING_KEYS = [
  'ttftMs',
  'promptTokens',
  'promptTokS',
  'genTokens',
  'genTokS',
  'retrievalMs',
  'queueMs',
];

export function parseArgs(argv) {
  const opts = {
    base: 'http://127.0.0.1:3000',
    ks: [3, 5],
    n: 8,
    searchN: 20,
    ask: true,
    search: true,
    config: 'dense',
    subset: 'dev2000',
    offset: 0,
    label: null,
    out: null,
    dryRun: false,
    merge: null,
  };
  const args = [...argv];
  const value = (name) => {
    const v = args.shift();
    if (v === undefined || v.startsWith('--')) throw new Error(`${name} needs a value`);
    return v;
  };
  const int = (name, min, max) => {
    const v = Number(value(name));
    if (!Number.isInteger(v) || v < min || v > max)
      throw new Error(`${name} must be an integer from ${min} to ${max}`);
    return v;
  };
  while (args.length) {
    const a = args.shift();
    if (a === '--merge') {
      opts.merge = [];
      while (args.length && !args[0].startsWith('--')) opts.merge.push(args.shift());
      if (opts.merge.length < 2) throw new Error('--merge needs at least two report files');
    } else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--no-ask') opts.ask = false;
    else if (a === '--no-search') opts.search = false;
    else if (a === '--k') opts.ks = value(a).split(',').map(Number);
    else if (a === '--n') opts.n = int(a, 2, MAX_ASKS);
    else if (a === '--search-n') opts.searchN = int(a, 1, 200);
    else if (a === '--offset') opts.offset = int(a, 0, 10_000);
    else if (a === '--config') opts.config = value(a);
    else if (a === '--subset') opts.subset = value(a);
    else if (a === '--label') opts.label = value(a);
    else if (a === '--out') opts.out = value(a);
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else opts.base = a;
  }
  opts.base = opts.base.replace(/\/+$/, '');
  if (!/^https?:\/\/[^/]+$/.test(opts.base))
    throw new Error(`base must be an origin URL: ${opts.base}`);
  if (
    opts.ks.length === 0 ||
    new Set(opts.ks).size !== opts.ks.length ||
    opts.ks.some((k) => !Number.isInteger(k) || k < 1 || k > 5)
  )
    throw new Error('--k must be distinct integers from 1 to 5, e.g. 3,5');
  if (!SEARCH_CONFIGS.includes(opts.config))
    throw new Error(`--config must be one of ${SEARCH_CONFIGS.join(', ')}`);
  if (opts.ask && plannedAsks(opts) > MAX_ASKS)
    throw new Error(
      `${plannedAsks(opts)} generations planned, at most ${MAX_ASKS} per run: production allows ` +
        '20 per client per UTC day. Lower --n, or spread the runs over days and use --merge.',
    );
  return opts;
}

/** One warm-up plus n per k_gen. */
export const plannedAsks = (o) => 1 + o.ks.length * o.n;

/**
 * Every question at every k_gen, in rounds, so slow drift of the host hits all k alike.
 * Two asks in a row never use the same question: llama-server keeps the last prompt in its
 * slot, and the shared passages of a repeated question would not be processed again.
 */
export function askSchedule(ks, n) {
  const out = [];
  for (let round = 0; round < ks.length; round++) {
    for (let q = 0; q < n; q++) out.push({ q, k: ks[(q + round) % ks.length] });
  }
  return out;
}

export function percentile(xs, p) {
  const s = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (s.length === 0) return null;
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

/** Interpolated, like percentile_cont in vps-slo.sh. Infinity (no first token) is allowed. */
export function median(xs) {
  const s = xs.filter((x) => typeof x === 'number' && !Number.isNaN(x)).sort((a, b) => a - b);
  if (s.length === 0) return null;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function stats(xs) {
  const n = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).length;
  return {
    n,
    p50: median(xs),
    p95: n >= MIN_FOR_P95 ? percentile(xs, 95) : null,
    min: percentile(xs, 0),
    max: percentile(xs, 100),
  };
}

const countBy = (xs) => xs.reduce((acc, x) => ({ ...acc, [x]: (acc[x] ?? 0) + 1 }), {});

/** Summary of raw records; the same function serves one run and a merge of several. */
export function summarize(searches, asks) {
  const search = {};
  for (const config of SEARCH_CONFIGS) {
    const rows = searches.filter((s) => s.config === config);
    if (rows.length === 0) continue;
    const ok = rows.filter((s) => s.status === 200);
    search[config] = {
      sent: rows.length,
      failed: rows.length - ok.length,
      serverMs: stats(ok.map((s) => s.serverMs)),
      clientMs: stats(ok.map((s) => s.clientMs)),
    };
  }
  const ask = {};
  for (const k of [...new Set(asks.map((a) => a.k))].sort((a, b) => a - b)) {
    const rows = asks.filter((a) => a.k === k);
    // Only real generations have llama timings. "stored" and the gate outcomes never do.
    const gen = rows.filter((a) => a.outcome === 'answered');
    ask[`k${k}`] = {
      sent: rows.length,
      outcomes: countBy(rows.map((a) => a.outcome)),
      ...Object.fromEntries(TIMING_KEYS.map((t) => [t, stats(gen.map((a) => a.timings?.[t]))])),
    };
  }
  return { search, ask };
}

const isLocal = (base) => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname);

const TIMEOUTS = ['timeout', 'client_timeout'];

/**
 * The TTFT part of ADR-028. It is defined for the VPS, so a local run gets no verdict.
 * An ask that timed out counts too, or the slowest asks would drop out of the median: with
 * the first token as this client saw it, or as infinitely slow if none came.
 */
export function ttftRule(base, asks) {
  const k3 = asks.filter((a) => a.k === 3);
  const timedOut = k3.filter((a) => TIMEOUTS.includes(a.outcome));
  const values = [
    ...k3.filter((a) => a.outcome === 'answered').map((a) => a.timings?.ttftMs),
    ...timedOut.map((a) => a.clientFirstTokenMs ?? Infinity),
  ].filter((x) => typeof x === 'number');
  const m = median(values);
  const p50 = Number.isFinite(m) ? m : null; // JSON has no Infinity
  const rule =
    `ADR-028: VPS TTFT p50 at k_gen 3 <= ${TTFT_RULE_MS / 1000} s ` +
    `(${values.length} asks, ${timedOut.length} timed out)`;
  if (isLocal(base)) return { rule, p50, verdict: 'not applicable (local stack, not the VPS)' };
  if (m === null) return { rule, p50, verdict: 'not measured' };
  if (values.length < MIN_FOR_VERDICT)
    return { rule, p50, verdict: `not enough samples (${values.length} of ${MIN_FOR_VERDICT})` };
  return { rule, p50, verdict: m <= TTFT_RULE_MS ? 'pass' : 'FAIL' };
}

const cell = (v) => (v === null || v === undefined ? '-' : String(Math.round(v * 10) / 10));
const range = (s) => `${cell(s.p50)} (${cell(s.min)} to ${cell(s.max)})`;

/** The two tables of docs/vps-measurements.md, ready to paste. */
export function markdown(summary) {
  const lines = [];
  if (Object.keys(summary.search).length) {
    lines.push('| config | n | failed | ml ms, p50 (min to max) | ml ms, p95 | client ms, p50 |');
    lines.push('|---|---|---|---|---|---|');
    for (const [c, s] of Object.entries(summary.search))
      lines.push(
        `| ${c} | ${s.serverMs.n} | ${s.failed} | ${range(s.serverMs)} | ${cell(s.serverMs.p95)} | ${cell(s.clientMs.p50)} |`,
      );
    lines.push('');
  }
  if (Object.keys(summary.ask).length) {
    lines.push(
      '| k_gen | generations | TTFT ms, p50 (min to max) | TTFT ms, p95 | prompt tokens, p50 | prompt tok/s, p50 | gen tokens, p50 | gen tok/s, p50 | outcomes |',
    );
    lines.push('|---|---|---|---|---|---|---|---|---|');
    for (const [k, a] of Object.entries(summary.ask))
      lines.push(
        `| ${k.slice(1)} | ${a.ttftMs.n} | ${range(a.ttftMs)} | ${cell(a.ttftMs.p95)} | ${cell(a.promptTokens.p50)} | ` +
          `${cell(a.promptTokS.p50)} | ${cell(a.genTokens.p50)} | ${cell(a.genTokS.p50)} | ${JSON.stringify(a.outcomes)} |`,
      );
    lines.push('', `"-" for p95 means fewer than ${MIN_FOR_P95} samples.`);
  }
  return lines.join('\n');
}

const UA = { 'user-agent': 'rag-eval-lab-measure/1' };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function bodyCode(res) {
  try {
    return JSON.parse(await res.text())?.code ?? null;
  } catch {
    return null;
  }
}

/**
 * Locally no proxy sets X-Forwarded-For, and web would count us among the unknown clients
 * (10 requests a minute, all routes). One fixed address = one client with the normal limits.
 * Never sent to a real host, where Traefik sets the header.
 */
const clientHeader = (url) =>
  isLocal(new URL(url).origin) ? { 'x-forwarded-for': '198.51.100.8' } : {};

const post = (url, payload, accept, timeoutMs) =>
  fetch(url, {
    method: 'POST',
    headers: { ...UA, ...clientHeader(url), 'content-type': 'application/json', accept },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

async function questions(opts, count) {
  const out = [];
  let page = Math.floor(opts.offset / 20) + 1;
  let skip = opts.offset % 20;
  while (out.length < count) {
    const res = await fetch(`${opts.base}/api/questions?subset=${opts.subset}&page=${page}`, {
      headers: UA,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`question list: HTTP ${res.status}`);
    const { items } = await res.json();
    if (!items?.length) break;
    out.push(...items.slice(skip));
    skip = 0;
    page++;
  }
  if (out.length < count)
    throw new Error(`${opts.subset} has ${out.length} questions from offset ${opts.offset}, need ${count}`);
  return out.slice(0, count);
}

const failureCode = (err) => (err?.name === 'TimeoutError' ? 'client_timeout' : 'network_error');

async function oneSearch(opts, q, config) {
  const t0 = performance.now();
  const rec = { config, questionId: q.id, status: null };
  try {
    const res = await post(
      `${opts.base}/api/search`,
      { question: q.text, questionId: q.id, config, k: 10 },
      'application/json',
      15_000,
    );
    if (res.status === 200) {
      const body = await res.json();
      rec.clientMs = Math.round(performance.now() - t0);
      rec.serverMs = body.timingsMs?.total ?? null;
      rec.stagesMs = body.timingsMs ?? null;
    } else {
      rec.code = await bodyCode(res);
      rec.retryAfterS = Number(res.headers.get('retry-after')) || null;
    }
    rec.status = res.status; // last: a body that never arrived is a failed search
  } catch (err) {
    rec.code = failureCode(err);
    rec.clientMs = Math.round(performance.now() - t0);
  }
  return rec;
}

/** One ask. The record holds ids, codes and timings, never question or answer text. */
async function oneAsk(opts, q, k) {
  const t0 = performance.now();
  const rec = { k, questionId: q.id, type: q.type, at: new Date().toISOString() };
  try {
    const res = await post(
      `${opts.base}/api/ask`,
      { question: q.text, questionId: q.id, config: opts.config, k },
      'text/event-stream',
      150_000,
    );
    if (!(res.headers.get('content-type') ?? '').startsWith('text/event-stream')) {
      rec.outcome = (await bodyCode(res)) ?? (res.status === 429 ? 'rate_limited' : `http_${res.status}`);
      rec.retryAfterS = Number(res.headers.get('retry-after')) || null;
      return rec;
    }
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      const [events, rest] = takeFrames(buf + decoder.decode(chunk, { stream: true }));
      buf = rest;
      for (const ev of events) {
        if (ev.name === 'token') rec.clientFirstTokenMs ??= Math.round(performance.now() - t0);
        else if (ev.name === 'done') {
          const done = JSON.parse(ev.data);
          rec.outcome = done.outcome;
          rec.timings = done.timings;
          rec.passagesInPrompt = done.passagesInPrompt?.length ?? null;
          rec.promptVersion = done.promptVersion;
        } else if (ev.name === 'error') rec.outcome = JSON.parse(ev.data).code;
      }
    }
    rec.outcome ??= 'stream_ended_early';
  } catch (err) {
    rec.outcome = failureCode(err);
  }
  rec.clientTotalMs = Math.round(performance.now() - t0);
  return rec;
}

/**
 * Runs the plan. `save` gets the report so far before the first request and after every
 * record, so an interrupted run keeps the day's generations. `gaps` and `log` are for tests.
 */
export async function runMeasure(opts, log = console.log, gaps = GAPS, save = () => {}) {
  const nQuestions = Math.max(opts.ask ? opts.n + 1 : 0, opts.search ? opts.searchN : 0);
  const schedule = opts.ask ? askSchedule(opts.ks, opts.n) : [];
  log(
    `plan: ${opts.search ? opts.searchN * SEARCH_CONFIGS.length : 0} searches, ` +
      `${opts.ask ? plannedAsks(opts) : 0} generations (1 warm-up), k_gen ${opts.ks.join(' and ')}, ` +
      `at least ${Math.ceil(
        ((opts.search ? opts.searchN * SEARCH_CONFIGS.length * gaps.searchMs : 0) +
          (opts.ask ? plannedAsks(opts) * gaps.askMs : 0)) /
          60_000,
      )} min, against ${opts.base}`,
  );
  if (opts.dryRun) return null;

  const health = await fetch(`${opts.base}/api/health`, {
    headers: UA,
    signal: AbortSignal.timeout(10_000),
  })
    .then((r) => r.json())
    .catch(() => null);
  const deps = health?.deps ?? {};
  if (deps.db !== 'ok' || deps.ml !== 'ok' || (opts.ask && deps.llm !== 'ok'))
    throw new Error(`not ready: db ${deps.db}, ml ${deps.ml}, llm ${deps.llm} (docs/runbook.md)`);

  const qs = await questions(opts, nQuestions);
  const started = new Date().toISOString();
  const searches = [];
  const asks = [];
  let stopped = null;
  const report = (finished) => {
    const summary = summarize(searches, asks);
    return {
      tool: 'measure-prod/1',
      started,
      finished,
      label: opts.label,
      base: opts.base,
      settings: {
        ks: opts.ks,
        n: opts.n,
        searchN: opts.searchN,
        config: opts.config,
        subset: opts.subset,
        offset: opts.offset,
      },
      stopped: finished ? stopped : 'interrupted',
      summary,
      ttftRule: ttftRule(opts.base, asks),
      searches,
      asks,
    };
  };
  save(report(null));

  /** Starts `fn` at least gapMs after the previous start; one retry when asked to wait. */
  let last = 0;
  const paced = async (gapMs, fn, mustWait) => {
    await wait(Math.max(0, last + gapMs - performance.now()));
    last = performance.now();
    let rec = await fn();
    if (mustWait(rec)) {
      const s = Math.min(rec.retryAfterS ?? 30, 90);
      log(`  asked to wait ${s} s (${rec.code ?? rec.outcome}), then one retry`);
      await wait(s * 1000);
      last = performance.now();
      rec = { ...(await fn()), retried: true };
    }
    return rec;
  };

  if (opts.search) {
    let silent = 0;
    for (let i = 0; i < opts.searchN && !stopped; i++) {
      for (const config of SEARCH_CONFIGS) {
        if (stopped) break;
        searches.push(
          await paced(
            gaps.searchMs,
            () => oneSearch(opts, qs[i], config),
            (r) => r.status === 429 || (r.status === 503 && r.code === 'busy'),
          ),
        );
        save(report(null));
        silent = searches.at(-1).status === null ? silent + 1 : 0;
        if (silent >= 3) stopped = '3 searches in a row without a response';
      }
    }
    log(`searches done: ${searches.filter((s) => s.status === 200).length}/${searches.length} ok`);
  }

  if (opts.ask && !stopped) {
    const doAsk = (q, k) => paced(gaps.askMs, () => oneAsk(opts, q, k), (r) => WAIT_CODES.includes(r.outcome));
    const print = (name, a) =>
      log(
        `${name} k ${a.k}: ${a.outcome}, TTFT ${cell(a.timings?.ttftMs)} ms, prompt ` +
          `${cell(a.timings?.promptTokens)} tok @ ${cell(a.timings?.promptTokS)} tok/s, gen ` +
          `${cell(a.timings?.genTokens)} @ ${cell(a.timings?.genTokS)} tok/s`,
      );
    const warm = await doAsk(qs[opts.n], opts.ks[0]);
    print('warm-up', warm);
    if (STOP_CODES.includes(warm.outcome)) stopped = warm.outcome;
    let failures = 0;
    for (const [i, { q, k }] of schedule.entries()) {
      if (stopped) break;
      const a = await doAsk(qs[q], k);
      asks.push(a);
      save(report(null));
      print(`${i + 1}/${schedule.length}`, a);
      failures = a.timings ? 0 : failures + 1;
      // "stored": the global budget is gone, nothing more will be generated today.
      if (STOP_CODES.includes(a.outcome) || a.outcome === 'stored') stopped = a.outcome;
      else if (failures >= 3) stopped = '3 failures in a row';
    }
  }
  if (stopped) log(`stopped early: ${stopped}. The report holds what was measured.`);

  return report(new Date().toISOString());
}

/** Pools reports of the same target and settings; refuses to mix labels or corpora. */
export function mergeReports(reports) {
  const key = (r) => JSON.stringify([r.base, r.label, r.settings.config, r.settings.subset]);
  for (const r of reports) {
    if (r.tool !== 'measure-prod/1') throw new Error('not a measure-prod report');
    if (key(r) !== key(reports[0]))
      throw new Error(`cannot pool different runs: ${key(r)} and ${key(reports[0])}`);
  }
  if (new Set(reports.map((r) => r.started)).size !== reports.length)
    throw new Error('the same run is given twice');
  const prompts = new Set(reports.flatMap((r) => r.asks.map((a) => a.promptVersion)).filter(Boolean));
  if (prompts.size > 1) throw new Error(`cannot pool different prompts: ${[...prompts].join(', ')}`);
  const asks = reports.flatMap((r) => r.asks);
  const summary = summarize(
    reports.flatMap((r) => r.searches),
    asks,
  );
  return { summary, ttftRule: ttftRule(reports[0].base, asks) };
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`measure-prod: ${err.message}`);
    return 2;
  }
  // Renamed into place, so an interruption while writing never leaves half a report.
  const save = (r) => {
    if (!opts.out) return;
    writeFileSync(`${opts.out}.tmp`, `${JSON.stringify(r, null, 2)}\n`);
    renameSync(`${opts.out}.tmp`, opts.out);
  };
  let report;
  try {
    report = opts.merge
      ? mergeReports(opts.merge.map((f) => JSON.parse(readFileSync(f, 'utf8'))))
      : await runMeasure(opts, console.log, GAPS, save);
  } catch (err) {
    console.error(`measure-prod: ${err.message}`);
    return 1;
  }
  if (!report) return 0;
  if (opts.out) {
    save(report);
    console.log(`report: ${opts.out}`);
  }
  console.log(`\n${markdown(report.summary)}`);
  console.log(`\n${report.ttftRule.rule}: ${report.ttftRule.verdict}`);
  const failed = Object.values(report.summary.search).some((s) => s.failed > 0);
  return report.stopped || failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main();
}
