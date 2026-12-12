import { DailyCaps } from './caps';

const clock = {
  t: Date.UTC(2026, 11, 10, 23, 0, 0),
  now() {
    return this.t;
  },
};

describe('daily caps (DOS-13), fake clock', () => {
  beforeEach(() => (clock.t = Date.UTC(2026, 11, 10, 23, 0, 0)));

  it('the 21st generation of one key gets 429 daily_limit with Retry-After to UTC midnight', () => {
    const c = new DailyCaps(clock, 20, 500);
    for (let i = 0; i < 20; i++) expect(c.take('203.0.113.1').ok).toBe(true);
    expect(c.take('203.0.113.1')).toEqual({
      ok: false,
      status: 429,
      code: 'daily_limit',
      retryAfterS: 3600,
    });
    expect(c.take('203.0.113.2').ok).toBe(true); // other keys unaffected
  });

  it('the global budget gives 503 daily_budget_reached for everyone', () => {
    const c = new DailyCaps(clock, 20, 30);
    for (let i = 0; i < 30; i++) expect(c.take(`198.51.100.${i}`).ok).toBe(true);
    expect(c.check('192.0.2.9')).toMatchObject({
      ok: false,
      status: 503,
      code: 'daily_budget_reached',
    });
  });

  it('check() never counts (refusals, failures before the slot, cancellations)', () => {
    const c = new DailyCaps(clock, 1, 1);
    for (let i = 0; i < 50; i++) expect(c.check('k').ok).toBe(true);
    expect(c.snapshot().global).toBe(0);
  });

  it('the UTC day rollover resets both counters', () => {
    const c = new DailyCaps(clock, 1, 1);
    expect(c.take('k').ok).toBe(true);
    expect(c.take('k').ok).toBe(false);
    clock.t += 3600 * 1000; // midnight UTC
    expect(c.take('k').ok).toBe(true);
  });

  it('flags the generation that used the last global unit, once, and ranks the top keys', () => {
    const c = new DailyCaps(clock, 20, 5);
    const flags = ['a', 'b', 'a', 'c', 'a'].map((k) => c.take(k));
    expect(flags.map((f) => f.ok && f.exhausted === true)).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
    expect(c.take('d').ok).toBe(false); // refused afterwards, never flagged again
    expect(c.top(2)).toEqual([
      { key: 'a', count: 3 },
      { key: 'b', count: 1 },
    ]);
  });

  it('Retry-After is at least 1 s just before midnight', () => {
    clock.t = Date.UTC(2026, 11, 10, 23, 59, 59, 900);
    const c = new DailyCaps(clock, 0, 10);
    expect(c.check('k')).toMatchObject({ retryAfterS: 1 });
  });
});
