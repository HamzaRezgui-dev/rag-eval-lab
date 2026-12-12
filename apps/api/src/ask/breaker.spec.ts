import { CircuitBreaker } from './breaker';

const clock = {
  t: 1_000_000,
  now() {
    return this.t;
  },
};
const make = () => new CircuitBreaker(clock, 3, 30_000);
const healthy = () => Promise.resolve(true);
const sick = () => Promise.resolve(false);

describe('circuit breaker (DOS-12), fake clock', () => {
  beforeEach(() => (clock.t = 1_000_000));

  it('10 client aborts / 3 invalid_output / 3 truncated leave it closed (callers never record them)', async () => {
    const b = make();
    // aborts, invalid_output and truncated are not recorded by AnswerService; a completed
    // stream (even with invalid output) is a success.
    for (let i = 0; i < 3; i++) b.recordSuccess();
    expect(b.state()).toBe('closed');
    expect(await b.check(sick)).toEqual({ ok: true });
  });

  it('3 consecutive connect errors open it, retryAfterS = remaining seconds', async () => {
    const b = make();
    b.recordFailure();
    b.recordFailure();
    expect(b.state()).toBe('closed');
    b.recordFailure();
    expect(b.state()).toBe('open');
    expect(await b.check(healthy)).toEqual({ ok: false, retryAfterS: 30 });
    clock.t += 12_500;
    expect(await b.check(healthy)).toEqual({ ok: false, retryAfterS: 18 });
  });

  it('a success in between resets the count', () => {
    const b = make();
    b.recordFailure();
    b.recordFailure();
    b.recordSuccess();
    b.recordFailure();
    b.recordFailure();
    expect(b.state()).toBe('closed');
  });

  it('half-open: a healthy probe closes it', async () => {
    const b = make();
    [1, 2, 3].forEach(() => b.recordFailure());
    clock.t += 30_000;
    expect(b.state()).toBe('half_open');
    const probe = jest.fn(healthy);
    expect(await b.check(probe)).toEqual({ ok: true });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(b.state()).toBe('closed');
  });

  it('half-open: a failed probe re-opens it for another 30 s', async () => {
    const b = make();
    [1, 2, 3].forEach(() => b.recordFailure());
    clock.t += 31_000;
    expect(await b.check(sick)).toEqual({ ok: false, retryAfterS: 30 });
    expect(b.state()).toBe('open');
  });

  it('only one probe at a time; others are refused meanwhile', async () => {
    const b = make();
    [1, 2, 3].forEach(() => b.recordFailure());
    clock.t += 30_000;
    let finish: (v: boolean) => void = () => undefined;
    const slow = () => new Promise<boolean>((r) => (finish = r));
    const first = b.check(slow);
    expect((await b.check(healthy)).ok).toBe(false);
    finish(true);
    expect(await first).toEqual({ ok: true });
  });

  it('a probe that throws counts as failed', async () => {
    const b = make();
    [1, 2, 3].forEach(() => b.recordFailure());
    clock.t += 30_000;
    expect((await b.check(() => Promise.reject(new Error('x')))).ok).toBe(false);
  });
});
