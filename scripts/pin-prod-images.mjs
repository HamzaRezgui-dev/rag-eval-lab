#!/usr/bin/env node
// Pin docker-compose.prod.yml to the images of one publish run (ADR-050, threat model
// SC-2). Input: the `prod-images.json` artifact of the `publish` job in ci.yml:
//   {"commit": "<40 hex>", "images": {"db": "ghcr.io/...-db:sha-<commit>@sha256:<64 hex>", ...}}
//
//   gh run download <run id> -n prod-images -D /tmp/prod-images
//   node scripts/pin-prod-images.mjs /tmp/prod-images/prod-images.json
//   git diff docker-compose.prod.yml      # six image names, one commit, review, then commit
//
// Only `image:` lines of the six GHCR images change; nothing else in the file is touched.
// --file <path> pins another file (used by the tests).
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const IMAGES = ['db', 'migrate', 'ml', 'api', 'web', 'llm'];
const REPO = 'ghcr.io/hamzarezgui-dev/rag-eval-lab-';

/** Validates the artifact; returns {commit, images} or throws with a reason. */
export function parseManifest(text) {
  let m;
  try {
    m = JSON.parse(text);
  } catch {
    throw new Error('manifest is not JSON');
  }
  if (!m || typeof m.commit !== 'string' || !/^[0-9a-f]{40}$/.test(m.commit)) {
    throw new Error('manifest.commit must be a 40-character git sha');
  }
  const keys = Object.keys(m.images ?? {}).sort();
  if (JSON.stringify(keys) !== JSON.stringify([...IMAGES].sort())) {
    throw new Error(`manifest.images must have exactly: ${IMAGES.join(', ')}`);
  }
  for (const name of IMAGES) {
    const want = new RegExp(
      `^${REPO.replaceAll('.', '\\.')}${name}:sha-${m.commit}@sha256:[0-9a-f]{64}$`,
    );
    if (!want.test(m.images[name])) {
      throw new Error(
        `manifest.images.${name} must be ${REPO}${name}:sha-${m.commit}@sha256:<digest>`,
      );
    }
  }
  return { commit: m.commit, images: m.images };
}

/** Returns the compose text with every image line of the six images replaced. */
export function pinCompose(text, images) {
  const seen = new Set();
  const out = text.replace(
    /^(\s*image:\s*)ghcr\.io\/hamzarezgui-dev\/rag-eval-lab-([a-z]+):\S+$/gm,
    (line, prefix, name) => {
      if (!IMAGES.includes(name)) throw new Error(`unknown image in compose file: ${name}`);
      seen.add(name);
      return `${prefix}${images[name]}`;
    },
  );
  const missing = IMAGES.filter((n) => !seen.has(n));
  if (missing.length) throw new Error(`no image line found for: ${missing.join(', ')}`);
  return out;
}

function main(argv) {
  const args = argv.slice(2);
  const fileIdx = args.indexOf('--file');
  const file =
    fileIdx >= 0
      ? args.splice(fileIdx, 2)[1]
      : fileURLToPath(new URL('../docker-compose.prod.yml', import.meta.url));
  if (args.length !== 1) {
    console.error('usage: node scripts/pin-prod-images.mjs [--file <compose>] <prod-images.json>');
    return 2;
  }
  try {
    const { commit, images } = parseManifest(readFileSync(args[0], 'utf8'));
    const before = readFileSync(file, 'utf8');
    const after = pinCompose(before, images);
    writeFileSync(file, after);
    console.log(`pinned ${file} to commit ${commit}`);
    for (const n of IMAGES) console.log(`  ${n.padEnd(8)} ${images[n].split('@')[1]}`);
    return 0;
  } catch (err) {
    console.error(`pin-prod-images: ${err.message}`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv);
}
