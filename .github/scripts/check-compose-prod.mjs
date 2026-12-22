// Static check of docker-compose.prod.yml (ADR-023, ADR-050; threat model EXP-1, EXP-4,
// EXP-5, EXP-7, SC-2, CFG-4, DOS-8, DOS-16). Reads the rendered config on stdin:
//   docker compose -f docker-compose.prod.yml --profile tools config --format json \
//     | node .github/scripts/check-compose-prod.mjs [--require-pinned]
// Without --require-pinned, `:unpublished` placeholders are accepted (the file before the
// first publish). With it, every image must be `:sha-<git sha>@sha256:<digest>`, all from
// one commit: run it before deploying. Never prints environment values (the rendered
// config contains the interpolated secrets).
import { readFileSync } from 'node:fs';

const requirePinned = process.argv.includes('--require-pinned');
const REGISTRY = 'ghcr.io/hamzarezgui-dev/rag-eval-lab-';

// service -> [image, mem_limit MiB, memswap MiB or null, long-running]
const MiB = 1024 ** 2;
const EXPECTED = {
  db: ['db', 768, 768, true],
  migrate: ['migrate', 64, null, false],
  'models-init': ['ml', 256, null, false],
  ml: ['ml', 512, 512, true],
  api: ['api', 256, null, true],
  web: ['web', 256, null, true],
  llm: ['llm', 3072, 3072, true],
  'llm-init': ['ml', 256, null, false],
  'bundle-fetch': ['ml', 256, null, false],
  ops: ['ml', 384, null, false],
};
const NETWORKS = {
  db: ['backend'],
  migrate: ['backend'],
  'models-init': ['egress'],
  ml: ['backend'],
  api: ['backend'],
  web: ['backend', 'edge'],
  llm: ['backend'],
  'llm-init': ['egress'],
  'bundle-fetch': ['egress'],
  ops: ['backend'],
};
// Read-only rootfs as in docker-compose.yml (db and migrate are not, there either).
const READ_ONLY = [
  'models-init',
  'ml',
  'api',
  'web',
  'llm',
  'llm-init',
  'bundle-fetch',
  'ops',
];

const errors = [];
const check = (ok, msg) => {
  if (!ok) errors.push(msg);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const cfg = JSON.parse(readFileSync(0, 'utf8'));
const services = cfg.services ?? {};

check(
  same(Object.keys(services).sort(), Object.keys(EXPECTED).sort()),
  `services must be exactly ${Object.keys(EXPECTED).sort().join(', ')} (render with --profile tools)`,
);

const shas = new Set();
for (const [name, s] of Object.entries(services)) {
  const exp = EXPECTED[name];
  if (!exp) continue;
  const [img, mem, swap, longRunning] = exp;

  // Images only, from GHCR, tag + digest (SC-2).
  check(s.build == null, `${name}: no build in production (ADR-023)`);
  const m = new RegExp(
    `^${REGISTRY.replaceAll('.', '\\.')}${img}:(unpublished|sha-([0-9a-f]{40})@sha256:[0-9a-f]{64})$`,
  ).exec(s.image ?? '');
  check(m !== null, `${name}: image must be ${REGISTRY}${img}:sha-<git sha>@sha256:<digest>`);
  if (m && m[2]) shas.add(m[2]);
  if (m && m[1] === 'unpublished') {
    check(!requirePinned, `${name}: image not pinned yet (run scripts/pin-prod-images.mjs)`);
  }

  // Exposure (EXP-1, EXP-4): no published port anywhere; Traefik only for web.
  check(!s.ports, `${name}: must not publish ports`);
  const labels = s.labels ?? {};
  const traefik = Object.entries(labels).filter(([k]) => k.startsWith('traefik.'));
  if (name === 'web') {
    check(traefik.length === 0, 'web: Traefik labels come from Coolify, none in the file');
  } else {
    check(
      same(traefik, [['traefik.enable', 'false']]),
      `${name}: exactly one Traefik label, traefik.enable=false`,
    );
  }

  // Networks (EXP-5).
  check(
    same(Object.keys(s.networks ?? {}).sort(), NETWORKS[name]),
    `${name}: networks must be [${NETWORKS[name].join(', ')}]`,
  );

  // Hardening (CFG-4): non-root, no capabilities, no-new-privileges, no socket mounts.
  check(
    typeof s.user === 'string' && s.user !== '' && !/^(root|0)(:|$)/.test(s.user),
    `${name}: needs an explicit non-root user`,
  );
  check(same(s.cap_drop, ['ALL']), `${name}: cap_drop must be [ALL]`);
  check(
    (s.security_opt ?? []).some((o) => o.startsWith('no-new-privileges')),
    `${name}: needs no-new-privileges`,
  );
  check(!s.privileged, `${name}: must not be privileged`);
  check(s.cap_add == null, `${name}: must not add capabilities`);
  check(
    !(s.volumes ?? []).some((v) => String(v.source ?? '').includes('docker.sock')),
    `${name}: must not mount the Docker socket`,
  );
  check(
    (s.volumes ?? []).every((v) => v.type === 'volume'),
    `${name}: named volumes only (no bind mounts on the VPS)`,
  );
  if (READ_ONLY.includes(name)) check(s.read_only === true, `${name}: needs a read-only rootfs`);

  // Memory (plan.md section 10).
  check(String(s.mem_limit) === String(mem * MiB), `${name}: mem_limit must be ${mem} MiB`);
  if (swap !== null) {
    check(
      String(s.memswap_limit) === String(swap * MiB),
      `${name}: memswap_limit must be ${swap} MiB (never swaps)`,
    );
  }

  // Restart policy, health checks, log rotation (DOS-8).
  check(
    s.restart === (longRunning ? 'unless-stopped' : 'no'),
    `${name}: restart must be ${longRunning ? 'unless-stopped' : '"no"'}`,
  );
  if (longRunning) {
    const hc = s.healthcheck;
    check(
      hc && !hc.disable && Array.isArray(hc.test) && hc.test[0] === 'CMD',
      `${name}: needs a healthcheck (CMD form)`,
    );
  }
  check(
    s.logging?.driver === 'json-file' &&
      s.logging?.options?.['max-size'] &&
      s.logging?.options?.['max-file'],
    `${name}: json-file logging with max-size and max-file`,
  );

  // The internal eval route never exists in production (ADR-041, EXP-7).
  const env = Object.keys(s.environment ?? {});
  check(!env.some((k) => k.startsWith('INTERNAL_')), `${name}: no INTERNAL_* variable`);
}

if (shas.size > 1)
  errors.push(`images come from ${shas.size} different commits; pin one publish run`);

// Values that must hold exactly.
const svc = (n) => services[n] ?? {};
check((svc('llm').oom_score_adj ?? 0) === 0, 'llm: oom_score_adj must be 0 (DOS-16)');
check(svc('db').oom_score_adj === -500, 'db: oom_score_adj must be -500');
check(svc('llm').cpuset === '1-3', 'llm: cpuset must be 1-3 (ADR-020)');
check(svc('ml').cpuset === '0', 'ml: cpuset must be 0 (ADR-020)');
check(svc('ml').environment?.SERVE_SUBSET === 'full', 'ml: SERVE_SUBSET must be full');
check(svc('api').environment?.SERVE_SUBSET === 'full', 'api: SERVE_SUBSET must be full');
check(
  String(svc('api').environment?.LLM_API_KEY ?? '').length >= 32,
  'api: LLM_API_KEY must render to 32+ characters (use a placeholder that long when linting)',
);
check(
  svc('web').environment?.API_URL === 'http://api:3001',
  'web: API_URL must be http://api:3001',
);
check(
  svc('ml').depends_on?.['models-init']?.condition === 'service_completed_successfully',
  'ml must start after models-init completed',
);
check(
  (svc('ml').volumes ?? []).length === 1 &&
    svc('ml').volumes[0].source === 'models' &&
    svc('ml').volumes[0].read_only === true,
  'ml must mount exactly models read-only',
);
// Release bundles (ADR-051): the one-shot with egress has no credentials and writes only
// the bundles volume; the one with database credentials has no egress and reads it
// read-only. Neither runs at deploy time.
const vols = (n) => (svc(n).volumes ?? []).map((v) => [v.source, v.read_only === true]);
check(
  same(vols('bundle-fetch'), [['bundles', false]]),
  'bundle-fetch must mount exactly bundles (read-write)',
);
check(same(vols('ops'), [['bundles', true]]), 'ops must mount exactly bundles read-only');
check(
  Object.keys(svc('bundle-fetch').environment ?? {}).length === 0,
  'bundle-fetch must not get any environment variable (no credentials)',
);
for (const n of ['bundle-fetch', 'ops']) {
  check(same(svc(n).profiles, ['tools']), `${n} must only run on demand (profile tools)`);
}
check(cfg.networks?.backend?.internal === true, 'network backend must be internal');
check(!cfg.networks?.egress?.internal, 'network egress must allow egress');

if (errors.length) {
  for (const e of errors) console.log(`::error title=compose prod::${e}`);
  process.exit(1);
}
const state = shas.size === 1 ? `pinned to ${[...shas][0].slice(0, 12)}` : 'not pinned yet';
console.log(`compose prod: ${Object.keys(services).length} services as committed, images ${state}`);
