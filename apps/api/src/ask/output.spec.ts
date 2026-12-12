import { AnswerStream, mapCitations, parseOutput, topLevelKeys } from './output';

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

  it('JSON that is not an object (null, a string, a number) -> shape', () => {
    for (const content of ['null', '"x"', '5', 'true']) {
      expect(parseOutput(content, 3)).toEqual({ ok: false, reason: 'shape' });
    }
  });

  it('the 200-character limit counts code points, like the schema maxLength', () => {
    const ok = (answer: string) => parseOutput(JSON.stringify({ answer, citations: [] }), 3);
    expect(ok('a'.repeat(200))).toMatchObject({ ok: true });
    // 200 emoji are 400 UTF-16 units: still 200 characters
    expect(ok(cp(0x1f600).repeat(200))).toMatchObject({ ok: true });
    expect(ok(cp(0x1f600).repeat(201))).toEqual({ ok: false, reason: 'answer_length' });
  });

  it('exactly 4 distinct citations is the maximum; duplicates do not count', () => {
    expect(parseOutput('{"answer":"x","citations":[1,2,3,4]}', 5)).toEqual({
      ok: true,
      answer: 'x',
      citations: [1, 2, 3, 4],
    });
    expect(parseOutput('{"answer":"x","citations":[4,4,3,3,2,2,1,1]}', 4)).toEqual({
      ok: true,
      answer: 'x',
      citations: [4, 3, 2, 1],
    });
    // with 2 passages in the prompt the cap is 2 (min(4, nInPrompt)); 3 is out of range
    expect(parseOutput('{"answer":"x","citations":[1,2,3]}', 2)).toEqual({
      ok: false,
      reason: 'citation_range',
    });
  });

  it('a citation equal to the number of passages is in range', () => {
    expect(parseOutput('{"answer":"x","citations":[3]}', 3)).toMatchObject({
      ok: true,
      citations: [3],
    });
  });

  it('strips invisible characters from the final answer', () => {
    expect(parseOutput(`{"answer":"a${cp(0x202e)}b","citations":[]}`, 1)).toMatchObject({
      answer: 'ab',
    });
  });

  it.each([
    ['empty string', ''],
    ['spaces', '   '],
    ['newlines and tabs', '\n\t \r\n'],
    ['only invisible characters', `${cp(0x200b)}${cp(0x202e)}`],
    ['invisible and spaces', ` ${cp(0x2066)} ${cp(0xfeff)} `],
  ])('an answer that is empty after cleaning (%s) -> answer_empty (review S2)', (_n, answer) => {
    expect(parseOutput(JSON.stringify({ answer, citations: [1] }), 3)).toEqual({
      ok: false,
      reason: 'answer_empty',
    });
  });

  it('one visible character is enough, and the answer is trimmed', () => {
    expect(parseOutput('{"answer":"  7 \\n","citations":[]}', 3)).toEqual({
      ok: true,
      answer: '7',
      citations: [],
    });
  });

  it.each([
    ['answer twice', '{"answer": "Paris", "answer": "Lyon", "citations": [1]}'],
    ['answer twice, escaped key', '{"answer": "Paris", "\\u0061nswer": "Lyon", "citations": []}'],
    ['citations twice', '{"answer": "x", "citations": [1], "citations": [2]}'],
    ['answer after citations, twice', '{"citations": [], "answer": "a", "answer": "b"}'],
  ])('a repeated top-level key -> duplicate_key (review N1): %s', (_n, content) => {
    expect(parseOutput(content, 3)).toEqual({ ok: false, reason: 'duplicate_key' });
  });

  it('why N1 matters: the stream shows the first answer, JSON.parse keeps the last', () => {
    const content = '{"answer": "Paris", "answer": "Lyon", "citations": [1]}';
    expect(streamAll([content])).toBe('Paris');
    expect((JSON.parse(content) as { answer: string }).answer).toBe('Lyon');
  });

  it('the same key names inside strings or deeper levels are not duplicates', () => {
    expect(
      parseOutput('{"answer": "\\"answer\\": 1, \\"citations\\"", "citations": []}', 3),
    ).toMatchObject({ ok: true });
    expect(topLevelKeys('{"a": {"a": 1, "b": [{"a": 2}]}, "b": "a", "c": ["a", "b"]}')).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(topLevelKeys('{ "x\\\\" : 1 , "y" : {} }')).toEqual(['x\\', 'y']);
    expect(topLevelKeys('{}')).toEqual([]);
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
