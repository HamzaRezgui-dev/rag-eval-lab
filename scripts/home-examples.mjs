#!/usr/bin/env node
// Records the example questions of the home page from a running stack, so the page shows
// real search results without spending 12 searches per visit (the api allows 30 a minute).
//
//   node scripts/home-examples.mjs https://rag-eval-lab.hamzabuilds.dev \
//     > apps/web/lib/home-examples.json
//
// Run it again after a data release that changes the served corpus or a search method.
// The text is HotpotQA / Wikipedia (CC BY-SA 4.0), attributed in the page footer.

const LABELS = {
  '5a7a3bed5542996c55b2dd45': 'A band and its album',
  '5a73626b55429901807db01e': 'A mountain in Hong Kong',
  '5a775f8a5542994aec3b72ba': 'A singer and a soundtrack',
  '5a7296815542991f9a20c515': 'Coffee in space',
};
const METHODS = ['dense', 'hybrid', 'fts'];

const base = process.argv[2]?.replace(/\/+$/, '');
if (!base) {
  console.error('usage: node scripts/home-examples.mjs <base url>');
  process.exit(2);
}

async function json(path, init) {
  const res = await fetch(base + path, init);
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

// The dataset stores a few titles with an HTML entity ("Y&amp;T").
const amp = (s) => s.replaceAll('&amp;', '&');

const items = [];
for (const [id, label] of Object.entries(LABELS)) {
  const q = await json(`/api/questions/${id}`);
  const methods = {};
  const passages = new Map();
  for (const config of METHODS) {
    const res = await json('/api/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ question: q.text, questionId: id, config, k: 10 }),
    });
    methods[config] = {
      totalMs: Math.round(res.timingsMs.total),
      results: res.results.map((r) => ({
        title: amp(r.title),
        gold: r.gold?.isGold === true,
      })),
    };
    for (const r of res.results) {
      if (!r.gold?.isGold || passages.has(r.chunkId)) continue;
      passages.set(r.chunkId, {
        title: amp(r.title),
        sentences: r.sentences.map(amp),
        sentIds: r.gold.sentIds,
      });
    }
  }
  if (passages.size !== 2) throw new Error(`${id}: ${passages.size} of 2 passages in any top 10`);
  items.push({
    id,
    label,
    question: q.text,
    answer: q.answer,
    passages: [...passages.values()],
    methods,
  });
}
console.log(
  JSON.stringify({
    capturedAt: new Date().toISOString().slice(0, 10),
    source: base,
    items,
  }),
);
