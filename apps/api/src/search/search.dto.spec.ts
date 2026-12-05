import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { SearchDto } from './search.dto';

function check(payload: Record<string, unknown>) {
  const dto = plainToInstance(SearchDto, payload);
  return { dto, errors: validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }) };
}

const ok = { question: 'Who directed Alien?', config: 'fts' };

describe('SearchDto', () => {
  it('counts code points: 300 letters pass, 300 letters + U+FE0F do not', () => {
    expect(check({ ...ok, question: 'a'.repeat(300) }).errors).toEqual([]);
    expect(check({ ...ok, question: `${'a'.repeat(300)}\uFE0F` }).errors.length).toBe(1);
  });

  it('accepts a valid request', () => {
    expect(check({ ...ok, k: 5, questionId: '5adde3a45542997545bbbdc2' }).errors).toEqual([]);
  });

  it('normalizes the question (NUL, control chars, whitespace, NFKC)', () => {
    const { dto, errors } = check({ ...ok, question: ' Who\u0000 di\u0007rected\n\n ﬁlms? ' });
    expect(errors).toEqual([]);
    expect(dto.question).toBe('Who directed films?');
  });

  it.each([
    ['too short', { ...ok, question: 'ab' }],
    ['too long', { ...ok, question: 'a'.repeat(301) }],
    ['too many UTF-8 bytes', { ...ok, question: '😀'.repeat(160) }],
    ['short after normalization', { ...ok, question: '\u0000\u0001 a \u0002' }],
    ['not a string', { ...ok, question: 42 }],
    ['unknown config', { ...ok, config: 'bm25' }],
    ['k too large', { ...ok, k: 21 }],
    ['k zero', { ...ok, k: 0 }],
    ['k not an integer', { ...ok, k: 2.5 }],
    ['k as string', { ...ok, k: '5' }],
    ['bad questionId', { ...ok, questionId: '../internal' }],
    ['unknown field', { ...ok, admin: true }],
  ])('rejects %s', (_name, payload) => {
    expect(check(payload).errors.length).toBeGreaterThan(0);
  });

  it('accepts offline-only configs at the DTO level (rejected later with 422)', () => {
    expect(check({ ...ok, config: 'hybrid_rerank' }).errors).toEqual([]);
  });
});

describe('SearchDto bounds (added by the M1 test pass)', () => {
  const errorsFor = (question: string) => check({ ...ok, question }).errors;

  it.each([
    ['3 chars', 'abc'],
    ['300 chars', 'a'.repeat(300)],
    ['300 chars after trimming', `  ${'a'.repeat(300)}  `],
    ['600 UTF-8 bytes (200 x 3-byte chars)', 'あ'.repeat(200)],
    ['150 emoji = 150 code points, 600 bytes', '\u{1F600}'.repeat(150)],
  ])('accepts %s', (_name, question) => {
    expect(errorsFor(question)).toEqual([]);
  });

  it.each([
    ['2 chars after normalization', '  a\u0000b  '],
    ['301 chars', 'a'.repeat(301)],
    ['601 UTF-8 bytes', `${'あ'.repeat(200)}a`],
    ['151 emoji (604 bytes)', '\u{1F600}'.repeat(151)],
    ['NFKC expansion past 300 chars', 'ﷺ'.repeat(17)], // 1 char -> 18 chars
  ])('rejects %s', (_name, question) => {
    expect(errorsFor(question).length).toBeGreaterThan(0);
  });

  it('counts bytes after normalization (control chars do not count)', () => {
    expect(errorsFor(`${'あ'.repeat(200)}\u0000\u0007`)).toEqual([]);
  });

  it.each([1, 20])('accepts k = %d', (k) => {
    expect(check({ ...ok, k }).errors).toEqual([]);
  });

  it.each([
    ['uppercase hex', '5ADDE3A45542997545BBBDC2'],
    ['23 chars', '5adde3a45542997545bbbdc'],
    ['25 chars', '5adde3a45542997545bbbdc2a'],
    ['newline suffix', '5adde3a45542997545bbbdc2\n'],
    ['number', 5],
  ])('rejects questionId %s', (_name, questionId) => {
    expect(check({ ...ok, questionId }).errors.length).toBeGreaterThan(0);
  });

  it.each([
    ['config as array', { ...ok, config: ['fts'] }],
    ['k as boolean', { ...ok, k: true }],
  ])('rejects %s', (_name, payload) => {
    expect(check(payload).errors.length).toBeGreaterThan(0);
  });
});
