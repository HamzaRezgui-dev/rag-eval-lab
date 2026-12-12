import { buildLlamaRequest } from '../../src/ask/prompt';
import { parseOutput } from '../../src/ask/output';
import { FAKE_KEY, FakeLlama } from '../fake-llama';
import { parseUser, scenario } from './server';

// The fake-llm container (browser e2e) reads the question and the passage titles out of
// the real request builder's output: if prompt.ts changes its layout, this fails here
// instead of as a confusing Playwright failure.
const passages = [
  { n: 1, chunkId: 11, title: 'Alien (film)', body: 'Alien is a 1979 film.', truncated: false },
  {
    n: 2,
    chunkId: 12,
    title: 'Ridley Scott',
    body: 'Ridley Scott is a director.',
    truncated: false,
  },
  { n: 3, chunkId: 13, title: 'Sigourney Weaver', body: 'An actress.', truncated: false },
];

const body = (question: string, n = 3) =>
  buildLlamaRequest(passages.slice(0, n), question) as unknown as Record<string, unknown>;

describe('fake-llm server', () => {
  it('parses the question and passage titles of buildLlamaRequest', () => {
    expect(parseUser(body('Who directed Alien?'))).toEqual({
      question: 'Who directed Alien?',
      passages: [
        { n: 1, title: 'Alien (film)' },
        { n: 2, title: 'Ridley Scott' },
        { n: 3, title: 'Sigourney Weaver' },
      ],
    });
  });

  it('answers with valid JSON and citations inside the prompt, deterministically', () => {
    for (const n of [1, 3]) {
      const s = scenario(body('Who directed Alien?', n));
      expect(s.name).toBe('answered');
      const out = parseOutput(s.script.output!, n);
      expect(out.ok).toBe(true);
      expect(scenario(body('Who directed Alien?', n))).toEqual(s);
    }
  });

  it.each([
    ['unsupported', true],
    ['abstain', true],
    ['xss', true],
    ['invalid', false],
  ])('marker fake-llm:%s gives the scripted output (valid JSON: %s)', (marker, valid) => {
    const s = scenario(body(`Who directed Alien? fake-llm:${marker}`));
    expect(s.name).toBe(marker);
    expect(parseOutput(s.script.output!, 3).ok).toBe(valid);
  });

  it('requires its own key, not the default test key; /health stays public', async () => {
    const key = 'k'.repeat(40);
    const llm = new FakeLlama(key);
    await llm.start();
    try {
      const health = await fetch(`${llm.url}/health`);
      expect(health.status).toBe(200);
      const tok = (k: string) =>
        fetch(`${llm.url}/tokenize`, {
          method: 'POST',
          headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' },
          body: '{"content":"abc"}',
        });
      expect((await tok(FAKE_KEY)).status).toBe(401);
      expect((await tok(key)).status).toBe(200);
    } finally {
      await llm.stop();
    }
  });
});
