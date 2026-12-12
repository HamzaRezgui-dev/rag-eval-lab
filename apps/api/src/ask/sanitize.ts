import { ADDED_TOKENS } from './special-tokens';

/**
 * Prompt hygiene for every text that goes into the generator prompt: the question and
 * each passage (threat model PI-5, PI-7(3), XSS-4). One function, applied after NFKC, so
 * full-width or compatibility spellings of a control token are caught too.
 *
 * 1. Control and invisible characters: bidi overrides/isolates and zero-width
 *    characters are removed (XSS-4); other C0/C1 controls become spaces.
 * 2. Every added token of the pinned tokenizer is removed, case-insensitively, until
 *    nothing changes (removing `<|pad|>` from `<|start_<|pad|>of_role|>` must not leave a
 *    new token behind), then any remaining `<|...|>` shape.
 * 3. Passage-header spoofing (PI-7): newlines are collapsed (a header can only start a
 *    line in the prompt) and `[n]` becomes `(n)`, so no text can claim to be passage n.
 */

/** U+202A..U+202E, U+2066..U+2069 (bidi), U+200B..U+200D, U+2060, U+FEFF (zero width). */
export const INVISIBLE = /[\u202A-\u202E\u2066-\u2069\u200B-\u200D\u2060\uFEFF]/g;

const ESCAPED = ADDED_TOKENS.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
const TOKEN_RE = new RegExp(ESCAPED.join('|'), 'gi');
const ROLE_SHAPE = /<\|[^<>|]{0,64}\|>/g;
const HEADER_REF = /\[(\s*\d+\s*)\]/g;

function untilStable(text: string, step: (s: string) => string): string {
  let prev = text;
  for (let i = 0; i < 32; i++) {
    const next = step(prev);
    if (next === prev) return next;
    prev = next;
  }
  return prev;
}

/** Bidi and zero-width characters out; used for model output too (XSS-4). */
export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE, '');
}

export function sanitizeForPrompt(raw: string): string {
  let s = raw.normalize('NFKC');
  s = stripInvisible(s);
  // other controls (incl. CR/LF/TAB and C1) -> space; lone surrogates dropped
  s = s.replace(/[\p{Cc}]/gu, ' ').replace(/\p{Cs}/gu, '');
  // Replaced by a space, so words around a removed token stay apart.
  s = untilStable(s, (x) => x.replace(TOKEN_RE, ' ').replace(ROLE_SHAPE, ' '));
  s = s.replace(HEADER_REF, '($1)');
  return s.replace(/\s+/g, ' ').trim();
}
