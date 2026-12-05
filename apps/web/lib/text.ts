/** Wikipedia link from a fixed prefix + encoded title (XSS-1: never a URL from data). */
export function wikipediaUrl(title: string): string {
  return `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`;
}

export interface Segment {
  text: string;
  gold: boolean;
}

/** Split a passage into sentence segments flagged as gold or not. Rendering happens in
 * React (text nodes and <mark> elements), never by building HTML strings. */
export function sentenceSegments(sentences: string[], goldIds: number[] = []): Segment[] {
  const gold = new Set(goldIds);
  return sentences.map((text, i) => ({ text, gold: gold.has(i) }));
}

export function errorMessage(status: number, code: string, retryAfter: string | null): string {
  const wait = retryAfter ? ` Retry in ${retryAfter} s.` : '';
  switch (code) {
    case 'rate_limited':
      return `Too many requests.${wait}`;
    case 'busy':
      return `Search is busy.${wait}`;
    case 'retrieval_unavailable':
    case 'api_unavailable':
      return `Search is temporarily unavailable.${wait}`;
    case 'config_unavailable':
      return 'This retrieval config is not available yet.';
    case 'config_offline_only':
      return 'This config is evaluated offline only (too expensive for this CPU).';
    case 'query_too_long':
      return 'This question is too long (at most 300 characters).';
    case 'invalid_request':
      return 'Please enter a question between 3 and 300 characters.';
    default:
      return `Request failed (${status}).`;
  }
}
