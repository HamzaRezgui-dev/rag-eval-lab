// Compose test for the generator (threat model EXP-9, SC-12, SC-13, CFG-6, DOS-11).
// Reads `docker compose --profile gen config --format json` on stdin and fails on any
// drift from the committed llm configuration. Never prints environment values (the
// rendered config contains interpolated .env values).
//   docker compose --profile gen config --format json | node .github/scripts/check-compose-llm.mjs
import { readFileSync } from 'node:fs';

const GGUF =
  '/gguf/ibm-granite/granite-4.0-micro-GGUF/55cded3dcb8ab9f0fdd5373f4e960ffb7fda1c61/granite-4.0-micro-Q4_K_M.gguf';

// The one committed llama-server command (EXP-9), flag by flag.
const COMMAND = [
  ['-m', GGUF],
  ['--host', '0.0.0.0'],
  ['--port', '8080'],
  ['-c', '1536'],
  ['-np', '1'],
  ['-t', '3'],
  ['-tb', '3'],
  ['-b', '512'],
  ['-ub', '256'],
  ['--load-mode', 'none'],
  ['--cache-ram', '0'],
  ['-n', '128'],
  ['--timeout', '120'],
  ['--no-webui'],
  ['--no-slots'],
  ['--metrics'],
  ['--no-context-shift'],
  ['--fit', 'off'],
  ['-fa', 'auto'],
  ['--jinja'],
  ['--reasoning', 'off'],
].flat();

// Never allowed, even if the exact-list check above were relaxed (EXP-9 (3), CFG-6).
const FORBIDDEN = [
  /^--tools/,
  /^--agent/,
  /^--mcp/,
  /^--ui-mcp-proxy/,
  /^--allow-unauthenticated-tools/,
  /^--connect/,
  /^--models-(dir|preset)/,
  /^-hf/,
  /^--hf/,
  /^--media-path/,
  /^--path$/,
  /^--rpc/,
  /^--props/,
  /^--slot-save-path/,
  /^--log-prompts-dir/,
  /^--lora/,
  /^--embedding/,
  /^--rerank/,
  /^-v$/,
  /^--verbose/,
  /^--api-key/,
];

const errors = [];
const check = (ok, msg) => {
  if (!ok) errors.push(msg);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const cfg = JSON.parse(readFileSync(0, 'utf8'));
const llm = cfg.services?.llm;
const init = cfg.services?.['llm-init'];
if (!llm || !init) {
  console.error('llm or llm-init missing: run `docker compose --profile gen config --format json`');
  process.exit(1);
}

// EXP-9: exact command, no forbidden flag, env keys only LLAMA_API_KEY.
check(same(llm.command, COMMAND), `llm command differs from the committed list`);
for (const arg of llm.command ?? []) {
  check(!FORBIDDEN.some((re) => re.test(arg)), `llm command has a forbidden flag: ${arg}`);
}
// docker-compose.prod.yml also sets the secrets a service does not use to this literal, so
// that Coolify's env_file cannot fill them in (audit M-1); those keys carry nothing.
const PLACEHOLDER = 'not-for-this-service';
const realKeys = (env) => Object.keys(env ?? {}).filter((k) => env[k] !== PLACEHOLDER);
const envKeys = realKeys(llm.environment);
check(llm.environment?.LLAMA_API_KEY !== PLACEHOLDER, 'llm LLAMA_API_KEY must not be a placeholder');
check(
  !Object.keys(llm.environment ?? {}).some((k) => k.startsWith('LLAMA_ARG_')),
  'llm must have no LLAMA_ARG_* variable, whatever its value',
);
check(
  envKeys.every((k) => k === 'LLAMA_API_KEY'),
  `llm env keys must be a subset of {LLAMA_API_KEY}, got ${JSON.stringify(envKeys)}`,
);
check(llm.entrypoint == null, 'llm must keep the image entrypoint (key and LLAMA_ARG_* checks)');
// Network: backend only, nothing published, no router labels.
check(same(Object.keys(llm.networks ?? {}), ['backend']), 'llm networks must be [backend]');
check(!llm.ports, 'llm must not publish ports');
// Only `traefik.enable=false` is allowed (docker-compose.prod.yml sets it, EXP-1).
check(
  Object.entries(llm.labels ?? {}).every(
    ([k, v]) => !k.startsWith('traefik.') || (k === 'traefik.enable' && v === 'false'),
  ),
  'llm must have no traefik.* labels other than traefik.enable=false',
);
// SC-12: non-root, read-only rootfs, no capabilities.
check(llm.user === '65534:65534', 'llm user must be 65534:65534');
check(llm.read_only === true, 'llm must have a read-only rootfs');
check(same(llm.cap_drop, ['ALL']), 'llm must drop all capabilities');
check(
  (llm.security_opt ?? []).some((s) => s.startsWith('no-new-privileges')),
  'llm needs no-new-privileges',
);
// DOS-11 / ADR-020: memory and CPU limits of the VPS budget.
check(String(llm.mem_limit) === String(3 * 1024 ** 3), 'llm mem_limit must be 3g');
check(String(llm.memswap_limit) === String(3 * 1024 ** 3), 'llm memswap_limit must be 3g');
check(typeof llm.cpuset === 'string' && llm.cpuset.length > 0, 'llm needs a cpuset');
// SC-13: GGUF from its own volume, read-only; never the models volume; after llm-init.
const vols = llm.volumes ?? [];
check(
  vols.length === 1 &&
    vols[0].source === 'gguf' &&
    vols[0].target === '/gguf' &&
    vols[0].read_only === true,
  'llm must mount exactly gguf:/gguf:ro',
);
check(
  llm.depends_on?.['llm-init']?.condition === 'service_completed_successfully',
  'llm must depend on llm-init (service_completed_successfully)',
);
// llm-init: the fetch one-shot, egress only, no credentials.
check(same(init.entrypoint, ['python', '-m', 'rag_eval_ml', 'fetch']), 'llm-init must run fetch');
check(same(init.command, ['--what', 'gen']), 'llm-init must fetch --what gen');
check(same(Object.keys(init.networks ?? {}), ['egress']), 'llm-init networks must be [egress]');
check(
  realKeys(init.environment).every((k) => k === 'MODELS_DIR'),
  'llm-init must hold no credentials (env: MODELS_DIR only)',
);
check(
  (init.volumes ?? []).length === 1 && init.volumes[0].source === 'gguf',
  'llm-init mounts only the gguf volume',
);

// SC-12: every base image of the llm image pinned by digest; llama.cpp build >= b8146.
const dockerfile = readFileSync(new URL('../../apps/llm/Dockerfile', import.meta.url), 'utf8');
const froms = dockerfile.split('\n').filter((l) => /^FROM\s/i.test(l));
check(froms.length > 0, 'apps/llm/Dockerfile has no FROM');
for (const f of froms) {
  check(/@sha256:[0-9a-f]{64}(\s|$)/.test(f), `not pinned by digest: ${f}`);
}
const build = /llama\.cpp:server-b(\d+)@/.exec(dockerfile);
check(build !== null && Number(build[1]) >= 8146, 'llama.cpp server image must be >= b8146');

if (errors.length) {
  for (const e of errors) console.log(`::error title=compose llm::${e}`);
  process.exit(1);
}
console.log(`compose llm: ${COMMAND.length} command args, limits and isolation as committed`);
