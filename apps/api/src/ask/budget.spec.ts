import { type Counter, type RetrievedPassage, fitPassages, passageBudget } from './budget';
import { LIMITS, renderMessages } from './prompt';

/** Deterministic fake tokenizer: one token per whitespace-separated word. The template
 * overhead is a fixed 40 tokens, like a chat template's role markers. */
const words = (s: string) => (s.trim() ? s.trim().split(/\s+/).length : 0);
const counter = (overhead = 40): Counter & { calls: number } => {
  const c = {
    calls: 0,
    text: (s: string) => {
      c.calls += 1;
      return Promise.resolve(words(s));
    },
    prompt: (m: ReturnType<typeof renderMessages>) => {
      c.calls += 1;
      return Promise.resolve(overhead + m.reduce((n, x) => n + words(x.content), 0));
    },
  };
  return c;
};

/** A passage of `n` sentences of `w` words each. */
function passage(id: number, n: number, w: number): RetrievedPassage {
  const sentences = Array.from({ length: n }, (_, i) =>
    `${Array.from({ length: w - 1 }, () => 'word').join(' ')} s${i}.`.concat(' '),
  );
  return { chunkId: id, title: `Title ${id}`, text: sentences.join(''), sentences };
}

describe('token budget (ADR-026, DOS-15)', () => {
  it('budget is min(768, 1408 - fixed)', () => {
    expect(passageBudget(200)).toBe(768);
    expect(passageBudget(1000)).toBe(408);
    expect(passageBudget(1500)).toBe(0);
  });

  it('96-token question and 5 x 256-token passages stay <= 1408 tokens in total', async () => {
    const q = Array.from({ length: 96 }, (_, i) => `q${i}`).join(' ');
    const five = [1, 2, 3, 4, 5].map((id) => passage(id, 16, 16)); // 256 words each
    const r = await fitPassages(five, q, counter());
    expect(r.questionTokens).toBe(96);
    expect(r.promptTokens).toBeLessThanOrEqual(LIMITS.maxPromptTokens);
    const used = r.passages.reduce((n, p) => n + words(p.body) + 4, 0);
    expect(used).toBeLessThanOrEqual(LIMITS.passageBudget + 5 * 2);
    expect(r.passages.length).toBeLessThan(5); // 5 x 256 cannot fit 768
  });

  it('caps a long passage at 256 tokens at a sentence boundary and keeps filling', async () => {
    const long = passage(1, 30, 20); // 600 words
    const short = passage(2, 2, 10);
    const r = await fitPassages([long, short], 'Who?', counter());
    expect(r.passages[0]).toMatchObject({ chunkId: 1, truncated: true });
    expect(words(r.passages[0].body)).toBeLessThanOrEqual(256);
    expect(words(r.passages[0].body) % 20).toBe(0); // whole sentences only
    expect(r.passages[1]).toMatchObject({ chunkId: 2, truncated: false, n: 2 });
  });

  it('cuts the passage that overflows the budget, then stops', async () => {
    const three = [1, 2, 3, 4].map((id) => passage(id, 12, 20)); // 240 words each
    const r = await fitPassages(three, 'Who?', counter());
    const last = r.passages[r.passages.length - 1];
    expect(r.passages.map((p) => p.chunkId)).toEqual([1, 2, 3, 4].slice(0, r.passages.length));
    expect(last.truncated).toBe(true);
    const total = r.passages.reduce((n, p) => n + words(p.body), 0);
    expect(total).toBeLessThanOrEqual(LIMITS.passageBudget);
  });

  it('leaves out a passage whose first sentence does not fit', async () => {
    const huge = passage(1, 1, 300); // one 300-word sentence > 256 cap
    const r = await fitPassages([huge, passage(2, 1, 5)], 'Who?', counter());
    expect(r.passages).toEqual([]);
  });

  it('skips a passage that is empty after sanitizing and keeps filling (review N4)', async () => {
    const empty = {
      chunkId: 5,
      title: 'Only tokens',
      text: '<|end_of_text|>​<|start_of_role|>',
      sentences: ['<|end_of_text|>​', '<|start_of_role|>'],
    };
    const r = await fitPassages([passage(1, 1, 5), empty, passage(2, 1, 5)], 'Who?', counter());
    expect(r.passages.map((p) => [p.n, p.chunkId])).toEqual([
      [1, 1],
      [2, 2],
    ]);
    // first in rank order too: the next passage becomes passage 1
    const first = await fitPassages([empty, passage(3, 1, 5)], 'Who?', counter());
    expect(first.passages.map((p) => [p.n, p.chunkId])).toEqual([[1, 3]]);
  });

  it('numbers passages 1..n in prompt order and sanitizes titles and bodies', async () => {
    const p = {
      chunkId: 9,
      title: 'T <|end_of_text|>',
      text: 'Body [1] x.',
      sentences: ['Body [1] x.'],
    };
    const r = await fitPassages([p], 'Q', counter());
    expect(r.passages).toEqual([
      { n: 1, chunkId: 9, title: 'T', body: 'Body (1) x.', truncated: false },
    ]);
  });

  it('drops passages until the exact prompt count fits (template larger than assumed)', async () => {
    const two = [passage(1, 10, 20), passage(2, 10, 20)];
    // fixed overhead is counted first; then the final count is 400 tokens larger than the
    // pieces suggest (a template change): the last passage must go.
    let first = true;
    const c = counter();
    const tricky: Counter = {
      text: c.text,
      prompt: async (m) => {
        const base = await c.prompt(m);
        if (first) {
          first = false;
          return base;
        }
        return base + 1000;
      },
    };
    const r = await fitPassages(two, 'Who?', tricky);
    expect(r.promptTokens).toBeLessThanOrEqual(LIMITS.maxPromptTokens);
    expect(r.passages.length).toBeLessThan(2);
  });
});
