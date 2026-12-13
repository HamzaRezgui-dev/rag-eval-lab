// Builds apps/api/src/ask/stored-answers.json: the answers of one stored generation run,
// shown for dataset questions once the daily generation budget is used up (threat model
// DOS-13 (4), ADR-042, ADR-048). Plain Node 22+, no dependencies.
//
//   node apps/api/scripts/build-stored-answers.mjs \
//     --report eval/reports/dev2000/gen200/gen-dense-k3.json \
//     --chunks chunks.jsonl --out apps/api/src/ask/stored-answers.json
//   (cd apps/api && npx prettier --write src/ask/stored-answers.json)
//
// --chunks: one JSON object {id, title, text} per line for every chunk id in the run's
// `in_prompt` lists, exported from the database the run was made on, e.g.
//
//   psql -U postgres -d rag -Atc "select json_build_object('id', c.id, 'title', c.title,
//     'text', c.text) from rag.chunk c where c.id in (select
//     jsonb_array_elements_text(r.metrics->'passages_in_prompt')::bigint from
//     rag.eval_result r where r.run_id = '<run id>') order by c.id"
//
// Chunk ids are bigserial values of that one database, so the file never stores them.
// Each prompt passage is stored as a content key, sha256(title + U+0000 + text) in hex
// (the same function as passageKey() in stored-answers.ts); the api matches the keys
// against the passages it retrieves live and maps the citations to their chunk ids.
//
// The api matches a stored answer only if the run's `in_prompt` list is a PREFIX of the
// live retrieval (match() in stored-answers.ts). Since review N4 the prompt builder skips
// a passage that is empty after sanitizing, so a run made after that can have an
// `in_prompt` that is not a prefix of its retrieved list; such a question would silently
// never match. Check that every `in_prompt` is a prefix of the run's retrieval before
// committing a rebuilt file (ADR-048, amendment 2026-12-13).
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .reduce(
      (acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc),
      [],
    ),
);
for (const a of ['report', 'chunks', 'out']) {
  if (!args[a]) throw new Error(`--${a} is required`);
}

export const passageKey = (title, text) =>
  createHash('sha256').update(`${title}\u0000${text}`, 'utf8').digest('hex');

const report = JSON.parse(readFileSync(args.report, 'utf8'));
const chunks = new Map(
  readFileSync(args.chunks, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l))
    .map((c) => [Number(c.id), c]),
);

const cfg = report.config;
const gen = cfg.generation;
const rev = report.model_revisions;
if (cfg.kind !== 'generation') throw new Error('not a generation run');

const answers = {};
let skipped = 0;
for (const q of [...report.questions].sort((a, b) => a.question_id.localeCompare(b.question_id))) {
  if (q.status !== 'answered') {
    skipped += 1;
    continue;
  }
  const inPrompt = q.in_prompt.map((id) => {
    const c = chunks.get(Number(id));
    if (!c) throw new Error(`chunk ${id} (question ${q.question_id}) missing from --chunks`);
    return passageKey(c.title, c.text);
  });
  const cited = q.cited.map((id) => {
    const n = q.in_prompt.indexOf(id) + 1;
    if (n === 0) throw new Error(`question ${q.question_id} cites ${id}, not in its prompt`);
    return n;
  });
  answers[q.question_id] = { answer: q.answer, inPrompt, cited };
}

const out = {
  schema: 1,
  source: {
    runId: report.run_id,
    configName: report.config_name,
    subset: report.subset,
    config: cfg.config,
    k: cfg.k_gen,
    promptVersion: gen.promptVersion,
    codeVersion: report.code_version,
    llamaBuild: rev.generator.llama_build,
    generator: `${rev.generator.hf_repo}/${rev.generator.artifact}`,
    report: args.report,
  },
  passageKey: 'sha256 hex of title + U+0000 + text',
  answers,
};
writeFileSync(args.out, `${JSON.stringify(out, null, 1)}\n`);
console.log(
  JSON.stringify({ written: args.out, answers: Object.keys(answers).length, skipped }, null, 0),
);
