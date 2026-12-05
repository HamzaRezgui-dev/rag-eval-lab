/** Same normalization as ml-serve (apps/ml/src/rag_eval_ml/text.py): NFKC, control
 * characters and lone surrogates removed, whitespace collapsed (DOS-4, NUL in Postgres). */
export function normalizeQuestion(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\t\n\r]/g, ' ')
    .replace(/[\p{Cc}\p{Cs}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}
