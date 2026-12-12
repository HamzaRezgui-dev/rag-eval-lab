import { AnswerStream, mapCitations, parseOutput } from './output';

const cp = (...codes: number[]) => String.fromCodePoint(...codes);

function streamAll(chunks: string[]): string {
  const s = new AnswerStream();
  return chunks.map((c) => s.push(c)).join('');
}

describe('AnswerStream: only the answer string is streamed', () => {
  const output = '{\n  "answer": "Ridley \\"Sir\\" Scott\\n\\u00e9", "citations": [\n 2, 1 ]\n}';
  const expected = 'Ridley "Sir" Scott\né';

  it('whole output at once', () => {
    expect(streamAll([output])).toBe(expected);
  });

  it('same result split at every byte offset (escapes and keys cut in half)', () => {
    for (let i = 1; i < output.length; i++) {
      expect(streamAll([output.slice(0, i), output.slice(i)])).toBe(expected);
    }
  });

  it('one character at a time', () => {
    expect(streamAll([...output])).toBe(expected);
  });

  it('keeps a surrogate pair together when the escapes arrive apart', () => {
    const out = '{"answer": "\\ud83d\\ude00!", "citations": []}';
    for (let i = 1; i < out.length; i++) {
      const s = new AnswerStream();
      const a = s.push(out.slice(0, i));
      expect(a.length === 0 || a.codePointAt(0) !== 0xd83d || a.length > 1).toBe(true);
      expect(a + s.push(out.slice(i))).toBe(`${cp(0x1f600)}!`);
    }
  });

  it('ignores an "answer" key that is not top level, and citations come out silent', () => {
    expect(streamAll(['{"citations": [1], "answer": "x"}'])).toBe('x');
    expect(streamAll(['{"meta": {"answer": "no"}, "answer": "yes"}'])).toBe('yes');
  });

  it('strips bidi and zero-width characters from deltas (XSS-4)', () => {
    expect(streamAll([`{"answer": "a${cp(0x202e)}b${cp(0x200b)}c", "citations": []}`])).toBe('abc');
  });
});

describe('parseOutput: malformed model output is invalid_output (PI-3, PI-7)', () => {
  it('accepts a valid answer and de-duplicates citations', () => {
    expect(parseOutput('{"answer": "1937", "citations": [2, 2, 1]}', 3)).toEqual({
      ok: true,
      answer: '1937',
      citations: [2, 1],
    });
    expect(parseOutput('{"answer":"x","citations":[2,2]}', 2)).toMatchObject({ citations: [2] });
  });

  it.each([
    ['not json', '{"answer": "x", "citations": [1]', 'not_json'],
    ['empty', '', 'not_json'],
    ['array', '[1]', 'shape'],
    ['missing citations', '{"answer": "x"}', 'shape'],
    ['extra key', '{"answer": "x", "citations": [], "note": "hi"}', 'shape'],
    ['answer not a string', '{"answer": 5, "citations": []}', 'shape'],
    ['citations not a list', '{"answer": "x", "citations": 1}', 'shape'],
    ['citation 0', '{"answer": "x", "citations": [0]}', 'citation_range'],
    ['citation beyond the prompt', '{"answer": "x", "citations": [4]}', 'citation_range'],
    ['citation not an integer', '{"answer": "x", "citations": [1.5]}', 'citation_range'],
    ['citation as string', '{"answer": "x", "citations": ["1"]}', 'citation_range'],
    [
      'answer too long',
      JSON.stringify({ answer: 'a'.repeat(201), citations: [] }),
      'answer_length',
    ],
  ])('%s', (_name, content, reason) => {
    expect(parseOutput(content, 3)).toEqual({ ok: false, reason });
  });

  it('room for 3 passages, output citing 4 -> invalid', () => {
    expect(parseOutput('{"answer":"x","citations":[1,2,3,4]}', 3)).toEqual({
      ok: false,
      reason: 'citation_range',
    });
  });

  it('more than 4 distinct citations -> invalid even with 5 passages', () => {
    expect(parseOutput('{"answer":"x","citations":[1,2,3,4,5]}', 5)).toMatchObject({ ok: false });
  });

  it('strips invisible characters from the final answer', () => {
    expect(parseOutput(`{"answer":"a${cp(0x202e)}b","citations":[]}`, 1)).toMatchObject({
      answer: 'ab',
    });
  });

  it('maps passage numbers through the api list, never through model text', () => {
    const inPrompt = [
      { n: 1, chunkId: 70 },
      { n: 2, chunkId: 31 },
    ];
    expect(mapCitations([2, 1], inPrompt)).toEqual([31, 70]);
    expect(() => mapCitations([3], inPrompt)).toThrow();
  });
});
