/** Same normalization as ml-serve (apps/ml/src/rag_eval_ml/text.py): NFKC, control
 * characters and lone surrogates removed, whitespace collapsed (DOS-4, NUL in Postgres). */
export function normalizeQuestion(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\t\n\r]/g, ' ')
    .replace(/[\p{Cc}\p{Cs}\uFEFF]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Length in Unicode code points, as Python's len() counts it in ml-serve. */
export function codePoints(value: string): number {
  return [...value].length;
}

export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}
