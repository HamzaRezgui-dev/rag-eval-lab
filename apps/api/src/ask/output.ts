import { GENERATION } from './prompt';
import { stripInvisible } from './sanitize';

/**
 * Streams the growing `answer` string out of the model's JSON output as it arrives
 * (system-design 4.5 rule 9). The output is grammar-constrained JSON, but this scanner
 * does not rely on it: it tracks strings and nesting itself and only ever emits the
 * decoded characters of the top-level "answer" string value. Unicode escapes split
 * across chunks wait for their last hex digit; a surrogate pair is emitted whole.
 */
export class AnswerStream {
  private buf = '';
  private pos = 0;
  private depth = 0;
  private inString = false;
  private stringIsKey = false;
  private stringIsAnswer = false;
  private lastKey = '';
  private keyChars = '';
  private expectValue = false;
  private pendingHigh = '';
  private answerDone = false;

  /** Feed raw content; returns the newly decoded answer text (may be ''). */
  push(chunk: string): string {
    this.buf += chunk;
    let out = '';
    while (this.pos < this.buf.length) {
      const c = this.buf[this.pos];
      if (this.inString) {
        if (c === '\\') {
          const decoded = this.decodeEscape();
          if (decoded === null) break; // incomplete escape: wait for more
          this.emitChar(decoded, (s) => (out += s));
          continue;
        }
        if (c === '"') {
          this.endString();
          this.pos += 1;
          continue;
        }
        this.emitChar(c, (s) => (out += s));
        this.pos += 1;
        continue;
      }
      if (c === '"') {
        this.inString = true;
        // At depth 1, a string right after `{` or `,` is a key; after `:` it is a value.
        this.stringIsKey = this.depth === 1 && !this.expectValue;
        this.stringIsAnswer =
          this.depth === 1 && this.expectValue && this.lastKey === 'answer' && !this.answerDone;
        this.keyChars = '';
      } else if (c === '{' || c === '[') {
        this.depth += 1;
        this.expectValue = false;
      } else if (c === '}' || c === ']') {
        this.depth -= 1;
      } else if (c === ':') {
        this.expectValue = this.depth === 1;
      } else if (c === ',') {
        this.expectValue = false;
      }
      this.pos += 1;
    }
    return stripInvisible(out);
  }

  private emitChar(ch: string, emit: (s: string) => void): void {
    if (this.stringIsKey) {
      this.keyChars += ch;
      return;
    }
    if (!this.stringIsAnswer) return;
    const code = ch.charCodeAt(0);
    if (ch.length === 1 && code >= 0xd800 && code <= 0xdbff) {
      this.pendingHigh = ch;
      return;
    }
    if (this.pendingHigh) {
      emit(this.pendingHigh + ch);
      this.pendingHigh = '';
      return;
    }
    emit(ch);
  }

  private endString(): void {
    if (this.stringIsKey) this.lastKey = this.keyChars;
    if (this.stringIsAnswer) this.answerDone = true;
    if (!this.stringIsKey) this.expectValue = false;
    this.inString = false;
    this.stringIsKey = false;
    this.stringIsAnswer = false;
  }

  /** Decodes the escape at pos; null if the buffer ends inside it. */
  private decodeEscape(): string | null {
    const next = this.buf[this.pos + 1];
    if (next === undefined) return null;
    const simple: Record<string, string> = {
      '"': '"',
      '\\': '\\',
      '/': '/',
      b: '\b',
      f: '\f',
      n: '\n',
      r: '\r',
      t: '\t',
    };
    if (next in simple) {
      this.pos += 2;
      return simple[next];
    }
    if (next === 'u') {
      const hex = this.buf.slice(this.pos + 2, this.pos + 6);
      if (hex.length < 4) return null;
      this.pos += 6;
      return /^[0-9a-fA-F]{4}$/.test(hex) ? String.fromCharCode(parseInt(hex, 16)) : '';
    }
    this.pos += 2; // invalid escape: dropped; the final JSON.parse rejects the output
    return '';
  }
}

export type ParsedOutput =
  | { ok: true; answer: string; citations: number[] }
  | {
      ok: false;
      reason:
        | 'not_json'
        | 'shape'
        | 'duplicate_key'
        | 'answer_length'
        | 'answer_empty'
        | 'citation_range';
    };

/**
 * The keys of the top-level object of `json`, in source order, duplicates included.
 * Only called on text JSON.parse accepted, so the scan can rely on valid JSON.
 */
export function topLevelKeys(json: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let expectKey = false;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (c === '"') {
      let j = i + 1;
      while (json[j] !== '"') j += json[j] === '\\' ? 2 : 1;
      if (depth === 1 && expectKey) keys.push(JSON.parse(json.slice(i, j + 1)) as string);
      expectKey = false;
      i = j;
    } else if (c === '{' || c === '[') {
      depth += 1;
      expectKey = depth === 1 && c === '{';
    } else if (c === '}' || c === ']') {
      depth -= 1;
    } else if (c === ',') {
      expectKey = depth === 1;
    }
  }
  return keys;
}

/**
 * Re-validates the final output (PI-3, PI-7): exactly {answer: string <= 200 chars,
 * citations: integers 1..nInPrompt}, at most min(4, nInPrompt) distinct citations.
 * Duplicates are removed (first occurrence wins) before the count is checked.
 *
 * A repeated top-level key is refused: JSON.parse keeps the LAST "answer", while
 * AnswerStream has already streamed the FIRST, so the visitor would have seen a
 * different answer from the validated one. An answer that is empty after removing
 * invisible characters and trimming is refused too (it is not an answer).
 */
export function parseOutput(content: string, nInPrompt: number): ParsedOutput {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return { ok: false, reason: 'not_json' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: 'shape' };
  }
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== 'answer' || keys[1] !== 'citations') {
    return { ok: false, reason: 'shape' };
  }
  if (topLevelKeys(content).length !== 2) return { ok: false, reason: 'duplicate_key' };
  const { answer, citations } = value as { answer: unknown; citations: unknown };
  if (typeof answer !== 'string' || !Array.isArray(citations)) {
    return { ok: false, reason: 'shape' };
  }
  if ([...answer].length > GENERATION.answerMaxChars) return { ok: false, reason: 'answer_length' };
  const unique: number[] = [];
  for (const c of citations) {
    if (!Number.isInteger(c) || (c as number) < 1 || (c as number) > nInPrompt) {
      return { ok: false, reason: 'citation_range' };
    }
    if (!unique.includes(c as number)) unique.push(c as number);
  }
  if (unique.length > Math.min(GENERATION.maxCitations, nInPrompt)) {
    return { ok: false, reason: 'citation_range' };
  }
  const clean = stripInvisible(answer).trim();
  if (clean.length === 0) return { ok: false, reason: 'answer_empty' };
  return { ok: true, answer: clean, citations: unique };
}

/** Passage numbers -> chunk ids, from the api's own list of passages AS INCLUDED in the
 * prompt (after budget and truncation), never from model text (PI-7(2)). */
export function mapCitations(citations: number[], inPrompt: { n: number; chunkId: number }[]) {
  return citations.map((n) => {
    const p = inPrompt.find((x) => x.n === n);
    if (!p) throw new Error('citation outside the prompt'); // parseOutput already refused it
    return p.chunkId;
  });
}
