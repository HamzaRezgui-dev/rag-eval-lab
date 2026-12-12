// Real-model ask measurement (ADR-028 rule, threat model DOS-11): sequential dataset
// asks through the public origin (web -> api -> ml, llm), llm memory sampled from its
// cgroup and process after every ask. Plain Node 22+, no dependencies.
//
//   node apps/api/scripts/measure-ask.mjs --base http://127.0.0.1:3100 --n 40 --k 3 \
//     --docker docker.exe --llm rag-eval-lab-m4-llm-1 --out report.json [--label text]
//
// One warm-up ask (a question not among the n), then n distinct dataset questions of
// the served subset. Each ask gets its own client IP in X-Forwarded-For (web takes the
// rightmost entry; locally there is no proxy in front of web), so the per-IP limits of
// a single visitor (4/min, 20/day) do not throttle a measurement of the generator.
// Timings are llama-server's own (done.timings), plus the client-side times of events.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { hostname } from 'node:os';

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .reduce(
      (acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc),
      [],
    ),
);
const base = args.base ?? 'http://127.0.0.1:3000';
const n = Number(args.n ?? 40);
const k = Number(args.k ?? 3);
const config = args.config ?? 'dense';
const subset = args.subset ?? 'ci';
const docker = args.docker ?? 'docker';
const llm = args.llm ?? 'rag-eval-lab-llm-1';

function sh(cmd, argv) {
  return execFileSync(cmd, argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** llm memory: cgroup v2 files of the container and /proc of llama-server (pid 1). */
function memory() {
  const out = sh(docker, [
    'exec',
    llm,
    'sh',
    '-c',
    'cat /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.peak; ' +
      'grep -E "^(anon|file) " /sys/fs/cgroup/memory.stat; ' +
      'grep -E "^oom_kill " /sys/fs/cgroup/memory.events; ' +
      'grep -E "^(VmRSS|VmHWM|RssAnon|RssFile):" /proc/1/status',
  ]).split('\n');
  const kv = Object.fromEntries(
    out
      .slice(2)
      .filter(Boolean)
      .map((l) => l.split(/[:\s]+/).filter(Boolean))
      .map(([key, v]) => [key, Number(v)]),
  );
  return {
    cgroup_memory_current_bytes: Number(out[0]),
    cgroup_memory_peak_bytes: Number(out[1]),
    memory_stat_anon_bytes: kv.anon,
    memory_stat_file_bytes: kv.file,
    oom_kill: kv.oom_kill,
    process_VmRSS_kB: kv.VmRSS,
    process_VmHWM_kB: kv.VmHWM,
    process_RssAnon_kB: kv.RssAnon,
    process_RssFile_kB: kv.RssFile,
  };
}

function state() {
  const [oom, restarts, started] = sh(docker, [
    'inspect',
    llm,
    '--format',
    '{{.State.OOMKilled}} {{.RestartCount}} {{.State.StartedAt}}',
  ])
    .trim()
    .split(' ');
  return { OOMKilled: oom === 'true', RestartCount: Number(restarts), StartedAt: started };
}

async function json(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

async function questions(count) {
  const out = [];
  for (let page = 1; out.length < count; page++) {
    const r = await json(`${base}/api/questions?subset=${subset}&page=${page}`);
    if (r.items.length === 0) break;
    out.push(...r.items);
  }
  if (out.length < count) throw new Error(`only ${out.length} questions in ${subset}`);
  return out.slice(0, count);
}

/** One ask, read like a browser: split on blank lines, JSON.parse the data lines. */
async function ask(q, ip) {
  const t0 = performance.now();
  const res = await fetch(`${base}/api/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ question: q.text, questionId: q.id, config, k }),
  });
  const rec = { questionId: q.id, type: q.type, status: res.status, client: {} };
  if (!(res.headers.get('content-type') ?? '').startsWith('text/event-stream')) {
    rec.error = await res.json();
    return rec;
  }
  const dec = new TextDecoder();
  let buf = '';
  let tokens = 0;
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.search(/\n\n/)) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (block.startsWith(':')) continue;
      const event = /^event: (.*)$/m.exec(block)?.[1];
      const data = JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? 'null');
      const at = Math.round(performance.now() - t0);
      if (event === 'token') {
        tokens += 1;
        rec.client.firstTokenMs ??= at;
      } else if (event) {
        rec.client[`${event}Ms`] = at;
      }
      if (event === 'done') {
        rec.outcome = data.outcome;
        rec.answer = data.answer;
        rec.gold = data.gold?.answer ?? null;
        rec.nCitations = data.citations.length;
        rec.passagesInPrompt = data.passagesInPrompt.length;
        rec.timings = data.timings;
        rec.promptVersion = data.promptVersion;
      } else if (event === 'error') {
        rec.outcome = 'error';
        rec.error = data;
      }
    }
  }
  rec.tokenEvents = tokens;
  rec.client.totalMs = Math.round(performance.now() - t0);
  return rec;
}

const pct = (xs, p) => {
  const s = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  if (s.length === 0) return null;
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx];
};

const qs = await questions(n + 1);
const startState = state();
const afterLoad = memory();
console.log(`llm after load: ${JSON.stringify(afterLoad)}`);
const warm = await ask(qs[0], '192.0.2.200');
const afterWarmup = memory();
console.log(`warm-up: ${warm.outcome} ttft ${warm.timings?.ttftMs} ms`);
const asks = [];
const samples = [];
for (let i = 0; i < n; i++) {
  const r = await ask(qs[i + 1], `198.51.100.${(i % 250) + 1}`);
  const m = memory();
  asks.push(r);
  samples.push({
    i: i + 1,
    current: m.cgroup_memory_current_bytes,
    anon: m.memory_stat_anon_bytes,
    rssKb: m.process_VmRSS_kB,
  });
  console.log(
    `${i + 1}/${n} ${r.outcome} ttft ${r.timings?.ttftMs} ms, prompt ${r.timings?.promptTokens} tok ` +
      `@ ${r.timings?.promptTokS} tok/s, gen ${r.timings?.genTokens} @ ${r.timings?.genTokS} tok/s, ` +
      `mem ${(m.cgroup_memory_current_bytes / 2 ** 20).toFixed(1)} MiB`,
  );
}
const afterAll = memory();
const endState = state();
const t = (key) => asks.map((a) => a.timings?.[key]);
const growth = afterAll.cgroup_memory_current_bytes - afterWarmup.cgroup_memory_current_bytes;
const anonGrowth = afterAll.memory_stat_anon_bytes - afterWarmup.memory_stat_anon_bytes;
const peakRssGB = (afterAll.process_VmHWM_kB * 1024) / 1e9;
const ttftP50 = pct(t('ttftMs'), 50);
const report = {
  date: new Date().toISOString().slice(0, 10),
  label: args.label ?? null,
  host: args.host ?? hostname(),
  base,
  settings: { n, k, config, subset, llmContainer: llm },
  llm_state: { start: startState, end: endState },
  memory_after_load: afterLoad,
  memory_after_warmup: afterWarmup,
  memory_after_all: afterAll,
  memory_growth_after_warmup: {
    cgroup_current_bytes: growth,
    anon_bytes: anonGrowth,
    rule:
      'DOS-11: cgroup memory.current and anon memory each grow by < 100 MB over the n asks; ' +
      'no OOM kill; no restart. memory.current includes reclaimable page cache (the GGUF ' +
      'read at load), so anon is the stricter signal.',
    pass:
      growth < 100e6 &&
      anonGrowth < 100e6 &&
      !endState.OOMKilled &&
      endState.RestartCount === startState.RestartCount &&
      endState.StartedAt === startState.StartedAt &&
      afterAll.oom_kill === 0,
  },
  summary: {
    outcomes: asks.reduce((acc, a) => ({ ...acc, [a.outcome]: (acc[a.outcome] ?? 0) + 1 }), {}),
    ttftMs: { p50: ttftP50, p95: pct(t('ttftMs'), 95), max: pct(t('ttftMs'), 100) },
    promptTokens: { p50: pct(t('promptTokens'), 50), max: pct(t('promptTokens'), 100) },
    promptTokS: { p50: pct(t('promptTokS'), 50), min: pct(t('promptTokS'), 0) },
    genTokens: { p50: pct(t('genTokens'), 50), max: pct(t('genTokens'), 100) },
    genTokS: { p50: pct(t('genTokS'), 50), min: pct(t('genTokS'), 0) },
    retrievalMs: { p50: pct(t('retrievalMs'), 50) },
    clientTotalMs: {
      p50: pct(
        asks.map((a) => a.client.totalMs),
        50,
      ),
    },
  },
  adr028_dev: {
    rule: 'switch if llm peak RSS > 2.9 GB, or free -m available < 0.5 GB under load (VPS), or VPS TTFT p50 at k_gen 3 > 15 s',
    peak_rss_GB: Number(peakRssGB.toFixed(3)),
    peak_rss_pass: peakRssGB <= 2.9,
    ttft_p50_s_dev: ttftP50 === null ? null : ttftP50 / 1000,
    ttft_note: 'dev machine only; the 15 s rule is defined for the VPS (M5)',
  },
  memory_samples: samples,
  warmup: warm,
  asks,
};
if (args.out) writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
console.log(
  JSON.stringify(
    {
      growth: report.memory_growth_after_warmup,
      summary: report.summary,
      adr028: report.adr028_dev,
    },
    null,
    2,
  ),
);
