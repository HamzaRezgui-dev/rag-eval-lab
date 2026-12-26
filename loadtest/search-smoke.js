// k6 smoke test of POST /api/search (plan.md M5, ADR-054): a low, constant rate that one
// visitor is allowed to send, with thresholds. It answers "is search still correct and fast
// when used steadily", not "how much can the box take". Only against your own stack:
//
//   make loadtest                                                  # local stack
//   make loadtest SMOKE_URL=https://rag-eval-lab.hamzabuilds.dev   # the deployed one
//
// Production allows 30 searches a minute per client, so RATE (per minute) is capped at 25.
// DURATION is capped at 10 minutes. The question list costs 1 read per run.
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';

const BASE = (__ENV.BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const SUBSET = __ENV.SUBSET || 'dev2000';
const RATE = Number(__ENV.RATE || 20);
const MINUTES = Number(__ENV.MINUTES || 2);
const CONFIGS = ['dense', 'fts', 'hybrid'];
// Locally no proxy sets X-Forwarded-For, and web would put us in the shared bucket of unknown
// clients (10 a minute). One fixed address = one client with the normal limits. Never sent to
// a real host, where Traefik sets the header.
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(BASE);
const HEADERS = {
  'content-type': 'application/json',
  ...(LOCAL ? { 'x-forwarded-for': '198.51.100.7' } : {}),
};

if (!Number.isInteger(RATE) || RATE < 1 || RATE > 25)
  throw new Error('RATE must be 1 to 25 searches per minute (production allows 30 per client)');
if (!(MINUTES > 0) || MINUTES > 10) throw new Error('MINUTES must be above 0 and at most 10');

export const options = {
  scenarios: {
    search: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1m',
      duration: `${Math.round(MINUTES * 60)}s`,
      preAllocatedVUs: 2,
      maxVUs: 4,
    },
  },
  // Chosen before any VPS measurement (docs/slo.md): the search target, and no error at all in
  // a run this small. dropped_iterations: the stack was too slow to even accept this rate.
  thresholds: {
    'http_req_failed{name:search}': ['rate==0'],
    'http_req_duration{name:search}': ['p(95)<1000'],
    checks: ['rate==1'],
    dropped_iterations: ['count==0'],
    // Always true: they only make k6 print the numbers per config.
    ...Object.fromEntries(CONFIGS.map((c) => [`http_req_duration{config:${c}}`, ['max>=0']])),
  },
  summaryTrendStats: ['min', 'med', 'p(95)', 'max', 'count'],
  userAgent: 'rag-eval-lab-loadtest/1',
};

export function setup() {
  const res = http.get(`${BASE}/api/questions?subset=${SUBSET}&page=1`, { tags: { name: 'setup' } });
  if (res.status !== 200) throw new Error(`question list: HTTP ${res.status}`);
  const questions = res.json('items').map((q) => ({ id: q.id, text: q.text }));
  if (questions.length === 0) throw new Error(`no questions in ${SUBSET}`);
  return questions;
}

export default function (questions) {
  // Counted over all VUs. __ITER is per VU: two VUs would send every search twice, the second
  // time to warm caches.
  const i = exec.scenario.iterationInTest;
  const config = CONFIGS[i % CONFIGS.length];
  const q = questions[Math.floor(i / CONFIGS.length) % questions.length];
  const res = http.post(
    `${BASE}/api/search`,
    JSON.stringify({ question: q.text, questionId: q.id, config, k: 10 }),
    { headers: HEADERS, tags: { name: 'search', config }, timeout: '10s' },
  );
  check(res, {
    'status is 200': (r) => r.status === 200,
    'has results for the asked config': (r) =>
      r.status === 200 && r.json('config') === config && r.json('results.#') > 0,
  });
}
