// node --test scripts/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { IMAGES, parseManifest, pinCompose } from './pin-prod-images.mjs';

const commit = 'a'.repeat(40);
const digest = (n) => String(n).repeat(64).slice(0, 64);
const manifest = () => ({
  commit,
  images: Object.fromEntries(
    IMAGES.map((n, i) => [
      n,
      `ghcr.io/hamzarezgui-dev/rag-eval-lab-${n}:sha-${commit}@sha256:${digest(i + 1)}`,
    ]),
  ),
});
const composeFile = fileURLToPath(new URL('../docker-compose.prod.yml', import.meta.url));
const script = fileURLToPath(new URL('./pin-prod-images.mjs', import.meta.url));

test('pins every image line of the committed prod file and nothing else', () => {
  const before = readFileSync(composeFile, 'utf8');
  const after = pinCompose(before, manifest().images);
  const changed = before.split('\n').filter((l, i) => l !== after.split('\n')[i]);
  // ml is used by ml, models-init, llm-init, bundle-fetch and ops.
  assert.equal(changed.length, 10);
  assert.ok(changed.every((l) => /^\s+image: ghcr\.io\//.test(l)));
  assert.equal(before.split('\n').length, after.split('\n').length);
  for (const n of IMAGES) assert.ok(after.includes(manifest().images[n]));
  assert.ok(!/image: \S+:unpublished/.test(after));
  // Idempotent, and a later pin replaces an earlier one.
  assert.equal(pinCompose(after, manifest().images), after);
});

test('rejects a manifest that does not match one commit and six digests', () => {
  const cases = {
    'not json': '{',
    'short commit': JSON.stringify({ ...manifest(), commit: 'abc' }),
    'missing image': JSON.stringify({
      commit,
      images: { ...manifest().images, llm: undefined },
    }),
    'extra image': JSON.stringify({
      commit,
      images: { ...manifest().images, 'ml-cli': manifest().images.ml },
    }),
    'other commit': JSON.stringify({
      commit,
      images: { ...manifest().images, web: manifest().images.web.replace(commit, 'b'.repeat(40)) },
    }),
    'tag without digest': JSON.stringify({
      commit,
      images: { ...manifest().images, api: manifest().images.api.split('@')[0] },
    }),
    'other registry': JSON.stringify({
      commit,
      images: { ...manifest().images, db: manifest().images.db.replace('ghcr.io', 'docker.io') },
    }),
  };
  for (const [name, text] of Object.entries(cases)) {
    assert.throws(() => parseManifest(text), Error, name);
  }
  assert.deepEqual(parseManifest(JSON.stringify(manifest())).commit, commit);
});

test('fails when the compose file lacks one of the images', () => {
  const text = readFileSync(composeFile, 'utf8').replace(/^.*rag-eval-lab-llm:.*$/m, '');
  assert.throws(() => pinCompose(text, manifest().images), /no image line found for: llm/);
});

test('CLI writes the file given with --file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-'));
  const file = join(dir, 'compose.yml');
  const json = join(dir, 'prod-images.json');
  writeFileSync(file, readFileSync(composeFile, 'utf8'));
  writeFileSync(json, JSON.stringify(manifest()));
  const r = spawnSync(process.execPath, [script, '--file', file, json], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(readFileSync(file, 'utf8').includes(manifest().images.web));
  const bad = spawnSync(process.execPath, [script, '--file', file, file], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
});
