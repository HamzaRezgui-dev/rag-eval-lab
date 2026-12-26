// node --test 'scripts/*.test.mjs'
// The VPS scripts against a stub `docker`, `vmstat` and `nproc`: the refusals that protect the
// live stack, and the parsing. They were also run on a real engine (docs/runbook.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

// State in files: $STUB/llm is "running" or "exited"; every call is appended to $STUB/calls.
const DOCKER = `#!/usr/bin/env bash
echo "$*" >>"$STUB/calls"
case "$1" in
  ps) for a in "$@"; do case "$a" in *service=*) s="\${a##*=}"; [ -e "$STUB/no-$s" ] || echo "id-$s" ;; esac; done ;;
  image) exit 0 ;;
  stop)
    # slow-stop: the daemon stops llm in its own time, whatever happens to this client.
    if [ -e "$STUB/slow-stop" ] && grep -q running "$STUB/llm"; then
      if [ ! -e "$STUB/stopping" ]; then
        touch "$STUB/stopping"
        setsid bash -c 'sleep 2; echo exited >"$STUB/llm"; rm "$STUB/stopping"' &
      fi
      while [ -e "$STUB/stopping" ]; do sleep 0.1; done
    else echo exited >"$STUB/llm"; fi ;;
  start) echo running >"$STUB/llm" ;;
  inspect)
    id="\${!#}"
    case "$*" in
      *State.Running*) if [ "$id" = id-llm ]; then grep -q running "$STUB/llm" && echo true || echo false; else echo true; fi ;;
      *StartedAt*) echo 2026-01-01T00:00:00Z ;;
      *Mounts*) echo coolify-prefix_gguf ;;
      *Health.Status*) echo healthy ;;
    esac ;;
  logs) cat "$STUB/log" ;;
  run)
    [ ! -e "$STUB/slow" ] || exec sleep 30
    [ ! -e "$STUB/oom" ] || exit 137
    [ ! -e "$STUB/load-ends" ] || case "$*" in *"--cpuset-cpus 1-3"*) sleep 4 ;; esac
    echo '{"n_threads": 3, "n_prompt": 366, "n_gen": 0, "avg_ts": 41.256, "stddev_ts": 0.504, "samples_ts": [ 1, 2 ]}'
    echo '{"n_threads": 3, "n_prompt": 0, "n_gen": 32, "avg_ts": 8.111, "stddev_ts": 0.02, "samples_ts": [ 1, 2 ]}' ;;
  exec)
    case "$*" in
      *VmHWM*) cat "$STUB/hwm" ;;
      *memory.stat*) echo "104857600 209715200 0" ;;
      *python*) [ ! -e "$STUB/load-ends" ] || exec sleep 5; cat >/dev/null; echo "load: stub done" ;;
      *psql*) cat >"$STUB/sql" ;;
    esac ;;
esac
`;
const VMSTAT = `#!/usr/bin/env bash
echo 'procs -----------memory----------'
echo ' r  b   swpd   free   buff  cache   si   so    bi    bo   in   cs us sy id wa st gu'
echo ' 9  9   1   1  1 1   999  999  1  1 1 1  1  1 1  0  99  0'
echo ' 1  0   1   1  1 1   0  0  1  1 1 1  1  1 80  0  2  0'
echo ' 1  0   1   1  1 1   4  8  1  1 1 1  1  1 60  0  6  0'
exec sleep 60
`;

function setup({ llm = 'running', availableMb = 5000, hwmKb = 2288240, flags = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vps-tools-'));
  const put = (name, text, exec) => {
    writeFileSync(join(dir, name), text);
    if (exec) chmodSync(join(dir, name), 0o755);
  };
  put('docker', DOCKER, true);
  put('vmstat', VMSTAT, true);
  put('nproc', '#!/bin/sh\necho 4\n', true);
  put('calls', '');
  put('llm', llm);
  put('hwm', `${hwmKb}\n`);
  put('meminfo', `MemTotal: 7900000 kB\nMemAvailable: ${availableMb * 1024} kB\n`);
  for (const f of flags) put(f, '');
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, STUB: dir, MEMINFO: join(dir, 'meminfo') };
  return {
    dir,
    put,
    env,
    run: (script, ...args) => {
      const r = spawnSync('bash', [join(HERE, script), ...args], { env, encoding: 'utf8', timeout: 60_000 });
      return { code: r.status, out: r.stdout + r.stderr };
    },
    calls: () => readFileSync(join(dir, 'calls'), 'utf8').split('\n'),
    llm: () => readFileSync(join(dir, 'llm'), 'utf8').trim(),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}
const started = (s, verb) => s.calls().some((c) => c.startsWith(`${verb} `));

test('bench: same llama.cpp image and model file as the deployed llm', () => {
  const sh = read('./vps-bench.sh');
  const image = /^IMAGE=(\S+)$/m.exec(sh)[1];
  assert.ok(read('../apps/llm/Dockerfile').includes(`FROM ${image} AS upstream`));
  const model = /^MODEL=(\S+)$/m.exec(sh)[1];
  assert.ok(read('../docker-compose.prod.yml').includes(`- ${model}\n`));
});

test('bench: refuses beside the live llm, touches nothing', () => {
  const s = setup();
  const r = s.run('vps-bench.sh', 'p');
  assert.equal(r.code, 2);
  assert.match(r.out, /add --pause-llm/);
  assert.ok(!started(s, 'stop') && !started(s, 'run'));
  s.done();
});

test('bench: too little memory means no bench, and llm is started again', () => {
  const s = setup({ availableMb: 3571 });
  const r = s.run('vps-bench.sh', 'p', '--pause-llm', '--out', join(s.dir, 'out'));
  assert.equal(r.code, 2);
  assert.match(r.out, /3571 MB available, 3572 MB needed/);
  assert.ok(started(s, 'stop') && !started(s, 'run'));
  assert.equal(s.llm(), 'running');
  s.done();
});

test('bench: a full sweep, limits on the container, summary, llm back', () => {
  const s = setup();
  const r = s.run('vps-bench.sh', 'p', '--pause-llm', '--out', join(s.dir, 'out'));
  assert.equal(r.code, 0, r.out);
  const runs = s.calls().filter((c) => c.startsWith('run '));
  assert.equal(runs.length, 4);
  for (const c of runs) {
    assert.match(c, /--memory 3072m --memory-swap 3072m/);
    assert.match(c, /--network none --read-only/);
    assert.match(c, /-v coolify-prefix_gguf:\/gguf:ro/);
  }
  assert.equal(runs.filter((c) => c.includes('--cpuset-cpus 1-3') && c.includes('-t 2,3 ')).length, 2);
  assert.equal(runs.filter((c) => c.includes('--cpuset-cpus 0-3') && c.includes('-t 3,4 ')).length, 2);
  const summary = readFileSync(join(s.dir, 'out', 'summary.md'), 'utf8');
  assert.match(summary, /\| pinned \| idle \| 3 \| pp366 \| 41\.26 \| 0\.50 \|/);
  assert.match(summary, /\| unpinned \| load \| 3 \| tg32 \| 8\.11 \| 0\.02 \|/);
  assert.equal(s.llm(), 'running');
  s.done();
});

test('bench: a killed bench (exit 137) fails, llm is started again', () => {
  const s = setup({ flags: ['oom'] });
  const r = s.run('vps-bench.sh', 'p', '--pause-llm', '--out', join(s.dir, 'out'));
  assert.equal(r.code, 2);
  assert.match(r.out, /137 = out of memory/);
  assert.equal(s.llm(), 'running');
  s.done();
});

test('bench: a dropped connection (SIGHUP) still starts llm again', async () => {
  const s = setup({ flags: ['slow'] });
  const p = spawn('bash', [join(HERE, 'vps-bench.sh'), 'p', '--pause-llm', '--out', join(s.dir, 'out')], {
    env: s.env,
    stdio: 'ignore',
  });
  const exit = new Promise((r) => p.on('exit', r));
  while (!started(s, 'run')) await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.llm(), 'exited');
  p.kill('SIGHUP');
  assert.equal(await exit, 130);
  assert.equal(s.llm(), 'running');
  s.done();
});

test('bench: Ctrl-C while llm is being stopped still ends with llm running', async () => {
  const s = setup({ flags: ['slow-stop'] });
  const p = spawn('bash', [join(HERE, 'vps-bench.sh'), 'p', '--pause-llm', '--out', join(s.dir, 'out')], {
    env: s.env,
    stdio: 'ignore',
    detached: true, // its own process group: a terminal signals the docker client too
  });
  const exit = new Promise((r) => p.on('exit', r));
  while (!existsSync(join(s.dir, 'stopping'))) await new Promise((r) => setTimeout(r, 20));
  process.kill(-p.pid, 'SIGINT');
  assert.equal(await exit, 130);
  while (existsSync(join(s.dir, 'stopping'))) await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.llm(), 'running');
  assert.ok(!started(s, 'run'));
  s.done();
});

test('bench: a load that ends before the bench marks the case', () => {
  const s = setup({ flags: ['load-ends'] });
  const r = s.run('vps-bench.sh', 'p', '--pause-llm', '--out', join(s.dir, 'out'));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /WARNING: the search load ended/);
  const summary = readFileSync(join(s.dir, 'out', 'summary.md'), 'utf8');
  assert.match(summary, /\| pinned \| load ended early \|/);
  assert.match(summary, /\| unpinned \| load \|/);
  s.done();
});

test('bench: dry run changes nothing', () => {
  const s = setup();
  const r = s.run('vps-bench.sh', 'p', '--dry-run');
  assert.equal(r.code, 0);
  assert.match(r.out, /llm running: 1/);
  assert.ok(!started(s, 'stop') && !started(s, 'run') && !existsSync(join(s.dir, 'out')));
  s.done();
});

test('watch: numbers, vmstat summary without the since-boot line, ADR-028 rules', () => {
  const good = setup();
  const ok = good.run('vps-watch.sh', 'p', '--seconds', '4', '--interval', '2');
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /\| llm \| 0\.105 \| 0\.210 \| 3072 \|/);
  assert.match(ok.out, /ok {3}llm peak RSS 2\.343 GB/);
  assert.match(ok.out, /2 samples of 2 s: steal 4\.0 % on average, 6 % at most; swap in 4 and out 8/);
  good.done();

  const cases = [
    [{ hwmKb: 2_840_000 }, /FAIL llm peak RSS 2\.908 GB/],
    [{ availableMb: 499 }, /FAIL host available memory: 499 MB/],
    [{ flags: ['no-llm'] }, /FAIL llm is not running/],
  ];
  for (const [opts, message] of cases) {
    const s = setup(opts);
    const r = s.run('vps-watch.sh', 'p', '--seconds', '4', '--interval', '2');
    assert.equal(r.code, 1);
    assert.match(r.out, message);
    s.done();
  }
});

test('slo: search numbers from the api log, other lines ignored', () => {
  const s = setup();
  const line = (status, ms, path = '/api/search') =>
    `{"level":30,"time":1798148911085,"req":{"id":"x","method":"POST","path":"${path}"},"client":"c","res":{"statusCode":${status}},"responseTime":${ms},"msg":"request"}\n`;
  s.put(
    'log',
    line(200, 20) + line(200, 1500) + line(200, 40) + line(503, 5) + line(429, 1) + line(200, 9, '/api/ask') + 'not json\n',
  );
  const r = s.run('vps-slo.sh', 'p');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /4 searches, plus 1 refused with 4xx/);
  assert.match(r.out, /good \(no 5xx, within 1000 ms\): 2 of 4 = 50\.00 %; 5xx: 1/);
  assert.match(r.out, /p50 20, p95 1500, p99 1500, max 1500/);
  const sql = readFileSync(join(s.dir, 'sql'), 'utf8');
  assert.ok(!/\b(insert|update|delete|alter|drop)\b/i.test(sql), 'read-only');
  s.done();
});

test('load: bounded rate and time', () => {
  const s = setup();
  assert.match(s.run('vps-search-load.sh', 'p', '--rps', '6').out, /--rps must be 1 to 5/);
  assert.match(s.run('vps-search-load.sh', 'p', '--seconds', '1801').out, /1 to 1800/);
  assert.match(s.run('vps-search-load.sh').out, /usage/);
  assert.ok(!started(s, 'exec'));
  s.done();
});
