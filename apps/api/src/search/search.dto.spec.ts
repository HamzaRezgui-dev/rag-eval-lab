import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { SearchDto } from './search.dto';

function check(payload: Record<string, unknown>) {
  const dto = plainToInstance(SearchDto, payload);
  return { dto, errors: validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }) };
}

const ok = { question: 'Who directed Alien?', config: 'fts' };

describe('SearchDto', () => {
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
