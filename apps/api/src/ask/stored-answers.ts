import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Stored answers from one generation eval run (threat model DOS-13 (4), ADR-042,
 * ADR-048): once the global daily generation budget is used up, a dataset question of
 * that run is answered with the answer the same model gave it in the run, next to the
 * passages retrieved live, instead of 503 daily_budget_reached. Nothing is generated.
 *
 * The data is a committed file (`stored-answers.json`, built by
 * scripts/build-stored-answers.mjs from the run's report), so it works on a fresh deploy
 * with no eval rows in the database. Chunk ids belong to the database a run was made on,
 * so the file stores each prompt passage as a content key instead, and a stored answer
 * is used only when the live retrieval for the same config and k returns exactly the
 * passages it was generated from, in the same order (the prompt numbering then matches,
 * and every citation maps to a passage on screen). Otherwise the ask gets
 * daily_budget_reached as before.
 */

export interface StoredSource {
  runId: string;
  configName: string;
  subset: string;
  config: string;
  k: number;
  promptVersion: string;
  codeVersion: string;
  llamaBuild: string;
  generator: string;
  report: string;
}

export interface StoredAnswerFile {
  schema: 1;
  source: StoredSource;
  passageKey: string;
  answers: Record<string, { answer: string; inPrompt: string[]; cited: number[] }>;
}

/** The content key of a passage: sha256(title + U+0000 + text), hex. The same function
 * as in scripts/build-stored-answers.mjs. */
export function passageKey(title: string, text: string): string {
  return createHash('sha256').update(`${title}\u0000${text}`, 'utf8').digest('hex');
}

export interface StoredMatch {
  answer: string;
  /** Chunk ids of this ask's retrieval, in prompt order. */
  passagesInPrompt: number[];
  /** Chunk ids, mapped from the stored passage numbers. */
  citations: number[];
  source: StoredSource;
}

export const STORED_ANSWERS_FILE = join(__dirname, 'stored-answers.json');

export class StoredAnswers {
  constructor(private readonly data: StoredAnswerFile | null) {}

  static fromFile(path = STORED_ANSWERS_FILE): StoredAnswers {
    return new StoredAnswers(JSON.parse(readFileSync(path, 'utf8')) as StoredAnswerFile);
  }

  get source(): StoredSource | null {
    return this.data?.source ?? null;
  }

  get size(): number {
    return this.data ? Object.keys(this.data.answers).length : 0;
  }

  /** Is there a stored answer for this question, asked with the run's config and k? */
  has(questionId: string | undefined, config: string, k: number): boolean {
    const d = this.data;
    return (
      d !== null &&
      questionId !== undefined &&
      Object.hasOwn(d.answers, questionId) &&
      d.source.config === config &&
      d.source.k === k
    );
  }

  /** The stored answer, if this ask's retrieval returned exactly its prompt passages. */
  match(
    questionId: string | undefined,
    config: string,
    k: number,
    results: { chunkId: number; title: string; text: string }[],
  ): StoredMatch | null {
    if (!this.has(questionId, config, k)) return null;
    const d = this.data as StoredAnswerFile;
    const stored = d.answers[questionId as string];
    const live = results.slice(0, stored.inPrompt.length);
    if (live.length !== stored.inPrompt.length) return null;
    for (let i = 0; i < live.length; i++) {
      if (passageKey(live[i].title, live[i].text) !== stored.inPrompt[i]) return null;
    }
    const passagesInPrompt = live.map((r) => r.chunkId);
    return {
      answer: stored.answer,
      passagesInPrompt,
      citations: stored.cited.map((n) => passagesInPrompt[n - 1]),
      source: d.source,
    };
  }
}
