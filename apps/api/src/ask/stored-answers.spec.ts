import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROMPT_VERSION } from './prompt';
import { STORED_ANSWERS_FILE, StoredAnswers, passageKey } from './stored-answers';

/** The committed report the stored answers were built from (ADR-048). */
const REPORT = join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  'eval',
  'reports',
  'dev2000',
  'gen200',
  'gen-dense-k3.json',
);

interface ReportQuestion {
  question_id: string;
  status: string;
  answer: string;
  cited: number[];
  in_prompt: number[];
}

describe('the committed stored answers (DOS-13 (4), ADR-048)', () => {
  const stored = StoredAnswers.fromFile();
  const file = JSON.parse(readFileSync(STORED_ANSWERS_FILE, 'utf8')) as {
    source: Record<string, unknown>;
    answers: Record<string, { answer: string; inPrompt: string[]; cited: number[] }>;
  };
  const report = JSON.parse(readFileSync(REPORT, 'utf8')) as {
    run_id: string;
    config_name: string;
    subset: string;
    code_version: string;
    config: { config: string; k_gen: number; generation: { promptVersion: string } };
    questions: ReportQuestion[];
  };

  it('come from the stored gen-dense-k3 run, with its config, k and prompt version', () => {
    expect(file.source).toMatchObject({
      runId: report.run_id,
      configName: report.config_name,
      subset: report.subset,
      codeVersion: report.code_version,
      config: report.config.config,
      k: report.config.k_gen,
      promptVersion: report.config.generation.promptVersion,
    });
  });

  it('were generated with the prompt the api uses today (else re-run gen200 and rebuild)', () => {
    expect(file.source.promptVersion).toBe(PROMPT_VERSION);
  });

  it('hold every answered question of the report, with its answer and citations', () => {
    const answered = report.questions.filter((q) => q.status === 'answered');
    expect(stored.size).toBe(answered.length);
    expect(stored.size).toBe(200);
    for (const q of answered) {
      const s = file.answers[q.question_id];
      expect(s.answer).toBe(q.answer);
      expect(s.inPrompt).toHaveLength(q.in_prompt.length);
      expect(s.cited).toEqual(q.cited.map((id) => q.in_prompt.indexOf(id) + 1));
      for (const key of s.inPrompt) expect(key).toMatch(/^[0-9a-f]{64}$/);
      for (const n of s.cited) {
        expect(n).toBeGreaterThanOrEqual(1);
        expect(n).toBeLessThanOrEqual(s.inPrompt.length);
      }
    }
  });
});

describe('StoredAnswers.match', () => {
  const passages = [
    { chunkId: 70, title: 'A', text: 'Alpha text.' },
    { chunkId: 31, title: 'B', text: 'Beta text.' },
    { chunkId: 12, title: 'C', text: 'Gamma text.' },
  ];
  const s = new StoredAnswers({
    schema: 1,
    source: {
      runId: 'r',
      configName: 'gen-dense-k3',
      subset: 'x',
      config: 'dense',
      k: 3,
      promptVersion: 'p',
      codeVersion: 'c',
      llamaBuild: 'b',
      generator: 'g',
      report: 'r',
    },
    passageKey: 'sha256 hex of title + U+0000 + text',
    answers: {
      q1: {
        answer: 'Alpha',
        inPrompt: passages.map((p) => passageKey(p.title, p.text)),
        cited: [2, 1],
      },
    },
  });

  it('passageKey is sha256(title U+0000 text), so "a b" + "c" differs from "a" + "b c"', () => {
    expect(passageKey('', '')).toBe(
      '6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d', // sha256("\0")
    );
    expect(passageKey('a b', 'c')).not.toBe(passageKey('a', 'b c'));
  });

  it('maps stored passage numbers to the chunk ids of this retrieval', () => {
    expect(s.match('q1', 'dense', 3, passages)).toMatchObject({
      answer: 'Alpha',
      passagesInPrompt: [70, 31, 12],
      citations: [31, 70],
    });
  });

  it('works with other chunk ids (a fresh database) as long as the content is the same', () => {
    const renumbered = passages.map((p, i) => ({ ...p, chunkId: 9000 + i }));
    expect(s.match('q1', 'dense', 3, renumbered)?.citations).toEqual([9001, 9000]);
  });

  it.each([
    ['another order', [passages[1], passages[0], passages[2]]],
    ['one passage changed', [passages[0], { ...passages[1], text: 'Beta text!' }, passages[2]]],
    ['fewer passages', passages.slice(0, 2)],
  ])('no match: %s', (_n, results) => {
    expect(s.match('q1', 'dense', 3, results)).toBeNull();
  });

  it('no match for another question, config or k, and none without a file', () => {
    expect(s.match('q2', 'dense', 3, passages)).toBeNull();
    expect(s.match(undefined, 'dense', 3, passages)).toBeNull();
    expect(s.match('q1', 'fts', 3, passages)).toBeNull();
    expect(s.match('q1', 'dense', 5, passages)).toBeNull();
    expect(new StoredAnswers(null).match('q1', 'dense', 3, passages)).toBeNull();
    expect(s.has('q1', 'dense', 3)).toBe(true);
    expect(s.has('__proto__', 'dense', 3)).toBe(false);
  });
});
