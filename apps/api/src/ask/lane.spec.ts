import { Aborted, GenerationLane, QueueTimeout, type Ticket } from './lane';

const clock = {
  t: 0,
  now() {
    return this.t;
  },
};
const noop = () => undefined;

describe('lane G admission and queue (ADR-021)', () => {
  beforeEach(() => {
    clock.t = 0;
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());

  it('admits 1 + queueMax tickets, then 503 with Retry-After = estimated wait', () => {
    const lane = new GenerationLane(clock, 3, 1_000_000, 10_000);
    const t = [1, 2, 3, 4].map(() => lane.admit());
    expect(t.every((a) => a.ok)).toBe(true);
    const fifth = lane.admit();
    expect(fifth).toEqual({ ok: false, retryAfterS: 40, reason: 'full' });
  });

  it('adaptive admission: refuses when the estimated wait passes maxWaitMs', () => {
    const lane = new GenerationLane(clock, 3, 45_000, 20_000);
    expect(lane.admit().ok).toBe(true); // wait 0
    expect(lane.admit().ok).toBe(true); // wait 20 s
    expect(lane.admit().ok).toBe(true); // wait 40 s
    expect(lane.admit()).toMatchObject({ ok: false, reason: 'wait', retryAfterS: 60 });
  });

  it('FIFO with positions; release hands the slot to the next waiter', async () => {
    const lane = new GenerationLane(clock, 3, 45_000, 10_000);
    const [a, b, c] = [1, 2, 3].map(() => {
      const r = lane.admit();
      if (!r.ok) throw new Error('not admitted');
      return r.ticket;
    });
    const sig = new AbortController().signal;
    await a.acquire(sig, noop);
    const posB: number[] = [];
    const posC: number[] = [];
    let bHas = false;
    const pb = b.acquire(sig, (p) => posB.push(p)).then(() => (bHas = true));
    const pc = c.acquire(sig, (p) => posC.push(p));
    expect(posB).toEqual([1, 1]);
    expect(posC).toEqual([2]);
    expect(lane.stats()).toMatchObject({ running: true, waiting: 2 });
    clock.t = 5_000;
    a.release();
    await pb;
    expect(bHas).toBe(true);
    expect(posC).toEqual([2, 1]);
    b.release();
    await pc;
    c.release();
    expect(lane.stats()).toMatchObject({ tickets: 0, waiting: 0, running: false });
  });

  it('measured job time moves the ETA', async () => {
    const lane = new GenerationLane(clock, 3, 45_000, 20_000);
    const r = lane.admit();
    if (!r.ok) throw new Error();
    await r.ticket.acquire(new AbortController().signal, noop);
    clock.t = 10_000;
    r.ticket.release();
    expect(lane.stats().avgJobMs).toBe(17_000); // 0.7 * 20 s + 0.3 * 10 s
  });

  it('a waiter past maxWaitMs gets QueueTimeout and leaves the queue', async () => {
    const lane = new GenerationLane(clock, 3, 45_000, 1_000);
    const sig = new AbortController().signal;
    const [a, b] = [lane.admit(), lane.admit()].map((x) => (x.ok ? x.ticket : null)!);
    await a.acquire(sig, noop);
    const pb = b.acquire(sig, noop);
    jest.advanceTimersByTime(45_000);
    await expect(pb).rejects.toBeInstanceOf(QueueTimeout);
    expect(lane.stats().waiting).toBe(0);
    b.release();
    a.release();
    expect(lane.stats()).toMatchObject({ tickets: 0, running: false });
  });

  it('an aborted waiter leaves the queue; a cancelled ask never takes the slot', async () => {
    const lane = new GenerationLane(clock, 3, 45_000, 1_000);
    const [a, b, c] = [1, 2, 3].map(() => (lane.admit() as unknown as { ticket: Ticket }).ticket);
    const live = new AbortController();
    await lane.acquire(a, live.signal, noop);
    const gone = new AbortController();
    const pb = lane.acquire(b, gone.signal, noop);
    let cHas = false;
    const pc = lane.acquire(c, live.signal, noop).then(() => (cHas = true));
    gone.abort();
    await expect(pb).rejects.toBeInstanceOf(Aborted);
    lane.release(b);
    lane.release(a);
    await pc;
    expect(cHas).toBe(true);
  });

  it('release is idempotent per ticket', () => {
    const lane = new GenerationLane(clock, 3, 45_000, 1_000);
    const r = lane.admit();
    if (!r.ok) throw new Error();
    r.ticket.release();
    r.ticket.release();
    expect(lane.stats().tickets).toBe(0);
    expect(lane.admit().ok).toBe(true);
  });
});
