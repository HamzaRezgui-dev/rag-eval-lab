// Dense search end to end through the public origin (web -> api -> ml -> db): a ci
// question with known gold paragraphs must return k results, embedding timings and at
// least one gold paragraph. Usage: node .github/scripts/dense-smoke.mjs [base URL]
const base = process.argv[2] ?? 'http://127.0.0.1:3000';
const qid = '5adde3a45542997545bbbdc2'; // comparison question, gold: Delmer Daves, Jean-Pierre Jeunet
const k = 5;

async function json(res) {
  if (!res.ok) throw new Error(`${res.url}: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

const question = await json(await fetch(`${base}/api/questions/${qid}`));
const r = await json(
  await fetch(`${base}/api/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: question.text, config: 'dense', k, questionId: qid }),
  }),
);
const gold = r.results.filter((x) => x.gold?.isGold).length;
console.log(
  `dense: ${r.results.length} results, ${gold} gold, timings ${JSON.stringify(r.timingsMs)}`,
);
const top = r.results.map((x) => `${x.rank}. ${x.title}${x.gold?.isGold ? ' (gold)' : ''}`);
console.log(top.join('\n'));
if (r.config !== 'dense' || r.results.length !== k || !(r.timingsMs.embed > 0) || gold < 1) {
  console.log('::error title=dense smoke::unexpected dense search response');
  process.exit(1);
}
