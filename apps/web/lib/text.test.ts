import { describe, expect, it } from 'vitest';
import { errorMessage, sentenceSegments, wikipediaUrl } from './text';

describe('wikipediaUrl', () => {
  it('encodes titles under a fixed prefix', () => {
    expect(wikipediaUrl('Ed Wood (film)')).toBe('https://en.wikipedia.org/wiki/Ed_Wood_(film)');
    expect(wikipediaUrl('javascript:alert(1)')).toBe(
      'https://en.wikipedia.org/wiki/javascript%3Aalert(1)',
    );
    expect(wikipediaUrl('a/../b?c#d')).toBe('https://en.wikipedia.org/wiki/a%2F..%2Fb%3Fc%23d');
  });
});

describe('sentenceSegments', () => {
  it('flags gold sentences by index and keeps text untouched', () => {
    const segs = sentenceSegments(['<b>A</b>.', ' B.', ' C.'], [0, 2]);
    expect(segs).toEqual([
      { text: '<b>A</b>.', gold: true },
      { text: ' B.', gold: false },
      { text: ' C.', gold: true },
    ]);
  });
});

describe('errorMessage', () => {
  it('explains query_too_long (ml-serve 422 passed through by api)', () => {
    expect(errorMessage(422, 'query_too_long', null)).toBe(
      'This question is too long (at most 300 characters).',
    );
  });

  it('includes Retry-After when present', () => {
    expect(errorMessage(429, 'rate_limited', '12')).toBe('Too many requests. Retry in 12 s.');
  });
});
