import { LIMITS, type PromptPassage, passageHeader, renderMessages } from './prompt';
import { sanitizeForPrompt } from './sanitize';

/**
 * Token budget for the prompt (ADR-026, threat model DOS-15), with exact counts from the
 * generator's own tokenizer (llama-server /tokenize, same vocab as the model).
 *
 *   passage budget = min(768, 1408 - tokens(rendered prompt without passages) - slack)
 *
 * Passages are added in rank order. A passage body is capped at 256 tokens and cut at a
 * sentence boundary; a passage that does not fit the remaining budget is cut the same
 * way, and filling stops there. A passage whose first sentence does not fit is left out
 * and filling stops; a passage that is empty after sanitizing is skipped.
 * Finally the whole rendered prompt (chat template included) is counted again and the
 * last passage dropped until it fits: the final number is exact, not an estimate.
 */

export interface Counter {
  /** Tokens of plain text (no special-token parsing). */
  text(s: string): Promise<number>;
  /** Tokens of the prompt llama-server would build for these messages (template
   * applied, special tokens parsed, BOS as the server adds it). */
  prompt(messages: ReturnType<typeof renderMessages>): Promise<number>;
}

export interface RetrievedPassage {
  chunkId: number;
  title: string;
  text: string;
  sentences: string[];
}

/** Separator and header slack per passage ("\n\n" between passages, BPE merges at the
 * joins); the final exact count is what guarantees the limit. */
const PER_PASSAGE_SLACK = 2;

export interface FitResult {
  passages: PromptPassage[];
  promptTokens: number;
  questionTokens: number;
  passageBudget: number;
}

export function passageBudget(fixedPromptTokens: number): number {
  return Math.max(0, Math.min(LIMITS.passageBudget, LIMITS.maxPromptTokens - fixedPromptTokens));
}

/** Longest prefix of sentences whose sanitized text fits `limit` tokens (binary search
 * over prefix lengths: O(log n) tokenizer calls). Returns null if not even one fits. */
async function fitSentences(
  sentences: string[],
  limit: number,
  count: Counter,
): Promise<{ body: string; tokens: number } | null> {
  let lo = 0;
  let hi = sentences.length;
  let best: { body: string; tokens: number } | null = null;
  // Invariant: a prefix of `lo` sentences fits (0 trivially), more than `hi` does not.
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    const body = sanitizeForPrompt(sentences.slice(0, mid).join(''));
    const tokens = await count.text(body);
    if (tokens <= limit && body.length > 0) {
      best = { body, tokens };
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

export async function fitPassages(
  retrieved: RetrievedPassage[],
  sanitizedQuestion: string,
  count: Counter,
): Promise<FitResult> {
  const questionTokens = await count.text(sanitizedQuestion);
  const fixed = await count.prompt(renderMessages([], sanitizedQuestion));
  const budget = passageBudget(fixed);
  let remaining = budget;
  const out: PromptPassage[] = [];
  for (const r of retrieved.slice(0, LIMITS.kMax)) {
    // A passage with nothing left after sanitizing (only control tokens or invisible
    // characters) gives the model nothing: skip it and try the next one, instead of
    // ending the fill there (review N4). It takes no passage number.
    const body = sanitizeForPrompt(r.text);
    if (body.length === 0) continue;
    const n = out.length + 1;
    const title = sanitizeForPrompt(r.title);
    const headerTokens = (await count.text(passageHeader(n, title))) + PER_PASSAGE_SLACK;
    const room = remaining - headerTokens;
    if (room <= 0) break;
    const bodyTokens = await count.text(body);
    const limit = Math.min(LIMITS.passageCap, room);
    if (bodyTokens <= limit) {
      out.push({ n, chunkId: r.chunkId, title, body, truncated: false });
      remaining -= headerTokens + bodyTokens;
      continue;
    }
    const sentences = r.sentences.length > 0 ? r.sentences : [r.text];
    const cut = await fitSentences(sentences, limit, count);
    if (!cut) break;
    out.push({ n, chunkId: r.chunkId, title, body: cut.body, truncated: true });
    remaining -= headerTokens + cut.tokens;
    if (limit < LIMITS.passageCap) break; // cut by the budget, not by the cap: full
  }
  // Exact check of the whole prompt; drop from the end until it fits.
  let promptTokens = await count.prompt(renderMessages(out, sanitizedQuestion));
  while (promptTokens > LIMITS.maxPromptTokens && out.length > 0) {
    out.pop();
    promptTokens = await count.prompt(renderMessages(out, sanitizedQuestion));
  }
  return { passages: out, promptTokens, questionTokens, passageBudget: budget };
}
