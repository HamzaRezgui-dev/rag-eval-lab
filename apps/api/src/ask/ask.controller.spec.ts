import { loadConfig } from '../config';
import { askLimitPerMin } from './ask.controller';

describe('askLimitPerMin (review N3)', () => {
  const at = (unknown: number, ask: number) => ({
    unknownClientLimitPerMin: unknown,
    ask: { limitPerMin: ask },
  });

  it('defaults: known clients 4/min, the shared unknown bucket 4/min too (not 10)', () => {
    const c = loadConfig({});
    expect(askLimitPerMin(false, c)).toBe(4);
    expect(askLimitPerMin(true, c)).toBe(4);
  });

  it('the unknown bucket is the stricter of the two limits', () => {
    expect(askLimitPerMin(true, at(10, 4))).toBe(4);
    expect(askLimitPerMin(true, at(2, 4))).toBe(2);
    expect(askLimitPerMin(true, at(10, 120))).toBe(10); // the fake-llm e2e stack
    expect(askLimitPerMin(false, at(2, 120))).toBe(120);
  });
});
