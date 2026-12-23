// Mutation tests of the secret rules in check-compose-prod.mjs (DB-5, audit M-1): each
// change to docker-compose.prod.yml below must fail the check with the expected message.
// Needs `docker compose` (no daemon): DOCKER=docker.exe on WSL without the docker CLI.
//   node --test '.github/scripts/*.test.mjs'
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(new URL('./check-compose-prod.mjs', import.meta.url));
const prod = readFileSync(new URL('../../docker-compose.prod.yml', import.meta.url), 'utf8');
const PLACEHOLDER = 'not-for-this-service';
const NAMES = ['POSTGRES_PASSWORD', 'RAG_OWNER_PASSWORD', 'OPS_PASSWORD', 'API_RO_PASSWORD', 'ML_RO_PASSWORD'];
// Distinct, recognisable dummies: the output must never contain one.
const secrets = Object.fromEntries(
  [...NAMES, 'LLM_API_KEY', 'NEW_SECRET'].map((n) => [n, `dummy-${n.toLowerCase()}-`.padEnd(44, 'x')]),
);
const env = {
  ...process.env,
  ...secrets,
  WSLENV: [process.env.WSLENV, ...Object.keys(secrets)].filter(Boolean).join(':'),
};

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'compose-prod-'));
});
after(() => rmSync(dir, { recursive: true }));

function check(yaml) {
  // stdin, so nothing but this text and the dummies is read (`-f -` has no project .env here).
  const rendered = execFileSync(
    process.env.DOCKER ?? 'docker',
    ['compose', '-f', '-', '--profile', 'tools', 'config', '--format', 'json'],
    { input: yaml, env, cwd: dir, encoding: 'utf8' },
  );
  const file = join(dir, 'source.yml');
  writeFileSync(file, yaml);
  const r = spawnSync(process.execPath, [checker, '--source', file], { input: rendered, encoding: 'utf8' });
  const out = r.stdout + r.stderr;
  for (const value of Object.values(secrets)) assert.ok(!out.includes(value), 'printed a secret');
  return { status: r.status, out };
}

/** Applies `change` to the text of one service only, and insists that it changed something. */
function inService(name, change) {
  const block = new RegExp(`^ {2}${name}:\\n(?:(?: {4}.*)?\\n)+`, 'm').exec(prod);
  assert.ok(block, `service ${name} not found`);
  const changed = change(block[0]);
  assert.notEqual(changed, block[0], 'the mutation changed nothing');
  return prod.replace(block[0], () => changed);
}

function rejects(yaml, message) {
  const { status, out } = check(yaml);
  assert.equal(status, 1, out);
  assert.match(out, message);
}

test('the committed file passes', () => {
  const { status, out } = check(prod);
  assert.equal(status, 0, out);
});

const SERVICES = ['migrate', 'models-init', 'ml', 'api', 'web', 'llm', 'llm-init', 'bundle-fetch', 'ops'];
for (const name of SERVICES) {
  test(`${name}: a missing placeholder fails`, () => {
    rejects(
      inService(name, (s) => s.replace(`      POSTGRES_PASSWORD: ${PLACEHOLDER}\n`, '')),
      new RegExp(`${name}: set POSTGRES_PASSWORD to`),
    );
  });
}

test('an empty placeholder fails (Coolify would fill it in)', () => {
  rejects(
    inService('web', (s) => s.replace(`OPS_PASSWORD: ${PLACEHOLDER}`, 'OPS_PASSWORD: ""')),
    /web: set OPS_PASSWORD to/,
  );
});

test('a new secret without placeholders fails in every other service', () => {
  const yaml = inService('api', (s) =>
    s.replace('      PORT: "3001"\n', '      PORT: "3001"\n      NEW_SECRET: ${NEW_SECRET:?set it}\n'),
  );
  const { status, out } = check(yaml);
  assert.equal(status, 1);
  for (const name of ['db', ...SERVICES.filter((s) => s !== 'api')]) {
    assert.match(out, new RegExp(`${name}: set NEW_SECRET to`));
  }
  assert.match(out, /api: NEW_SECRET must come from no secret/);
});

test('a new service fails', () => {
  const extra = `  extra:\n    image: x\n    environment:\n      A: ${'${OPS_PASSWORD:?x}'}\n`;
  rejects(prod.replace('\nnetworks:\n  edge', () => `\n${extra}\nnetworks:\n  edge`), /services must be exactly/);
});

test('a secret handed to a service that does not use it fails', () => {
  rejects(
    inService('ml', (s) => s.replace(`OPS_PASSWORD: ${PLACEHOLDER}`, 'OPS_PASSWORD: ${OPS_PASSWORD:?x}')),
    /ml: OPS_PASSWORD must come from no secret/,
  );
  rejects(
    inService('web', (s) => s.replace('      PORT: "3000"\n', '      PORT: "3000"\n      X: ${ML_RO_PASSWORD:?x}\n')),
    /web: X must come from no secret/,
  );
});

test('the wrong secret under the right key fails', () => {
  rejects(
    inService('ml', (s) => s.replace('${ML_RO_PASSWORD:?set ML_RO_PASSWORD}', '${OPS_PASSWORD:?x}')),
    /ml: PGPASSWORD must come from ML_RO_PASSWORD/,
  );
});

test('a placeholder where the real value belongs fails', () => {
  rejects(
    inService('db', (s) => s.replace('${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}', PLACEHOLDER)),
    /db: POSTGRES_PASSWORD must come from POSTGRES_PASSWORD/,
  );
});

test('a reference the scan cannot place, and an env_file, fail', () => {
  rejects(
    inService('migrate', (s) => s.replace('rag_owner@db', 'rag_owner:${RAG_OWNER_PASSWORD:?x}@db')),
    /use a variable only as a whole value/,
  );
  const file = join(dir, 'extra.env').replaceAll('\\', '/');
  writeFileSync(file, 'A=b\n');
  rejects(
    inService('web', (s) => s.replace('    environment:\n', `    env_file: ["${file}"]\n    environment:\n`)),
    /no env_file/,
  );
});

test('serving another corpus than the release fails', () => {
  rejects(
    inService('ml', (s) => s.replace('SERVE_SUBSET: dev2000', 'SERVE_SUBSET: full')),
    /ml: SERVE_SUBSET must be dev2000/,
  );
});
