import { type Clock, secondsToUtcMidnight, utcDay } from './clock';

/**
 * Daily generation caps (threat model DOS-13; Hamza 2026-12-10: 20 per client key and
 * 500 in total per UTC day). In memory, reset on restart (ADR-018, accepted).
 *
 * Counting rule: only asks that REACH the generation slot count (`take`). 429s, 503s,
 * retrieval failures, relevance-gated asks and cancellations before the slot never do;
 * an ask aborted after it reached the slot does (it cost a generation).
 */
export type CapDecision =
  | { ok: true }
  | { ok: false; status: 429; code: 'daily_limit'; retryAfterS: number }
  | { ok: false; status: 503; code: 'daily_budget_reached'; retryAfterS: number };

/** Upper bound on remembered client keys per day; beyond it new keys share one bucket. */
const MAX_KEYS = 100_000;
const OVERFLOW_KEY = '__overflow__';

export class DailyCaps {
  private day = '';
  private global = 0;
  private perKey = new Map<string, number>();

  constructor(
    private readonly clock: Clock,
    private readonly perClient: number,
    private readonly total: number,
  ) {}

  private roll(): void {
    const today = utcDay(this.clock.now());
    if (today !== this.day) {
      this.day = today;
      this.global = 0;
      this.perKey = new Map();
    }
  }

  private keyOf(key: string): string {
    return this.perKey.has(key) || this.perKey.size < MAX_KEYS ? key : OVERFLOW_KEY;
  }

  /** Would a generation for this key be allowed now? Does not count. The global budget
   * is tested first on purpose: once it is used up, every client gets
   * `daily_budget_reached` and may still get stored answers (ADR-048, 2026-12-13). */
  check(key: string): CapDecision {
    this.roll();
    const retryAfterS = secondsToUtcMidnight(this.clock.now());
    if (this.global >= this.total) {
      return { ok: false, status: 503, code: 'daily_budget_reached', retryAfterS };
    }
    if ((this.perKey.get(this.keyOf(key)) ?? 0) >= this.perClient) {
      return { ok: false, status: 429, code: 'daily_limit', retryAfterS };
    }
    return { ok: true };
  }

  /** Check and count in one step, when the ask reaches the slot. `exhausted` is true
   * exactly once per day: for the generation that used the last unit of the global
   * budget (the caller logs one `budget_exhausted` event, DOS-13 (6)). */
  take(key: string): CapDecision & { exhausted?: boolean } {
    const d = this.check(key);
    if (!d.ok) return d;
    const k = this.keyOf(key);
    this.perKey.set(k, (this.perKey.get(k) ?? 0) + 1);
    this.global += 1;
    return this.global === this.total ? { ok: true, exhausted: true } : d;
  }

  /** The `n` keys with the most generations today (raw keys: hash before logging). */
  top(n: number): { key: string; count: number }[] {
    this.roll();
    return [...this.perKey.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
      .map(([key, count]) => ({ key, count }));
  }

  snapshot(): { day: string; global: number; keys: number } {
    this.roll();
    return { day: this.day, global: this.global, keys: this.perKey.size };
  }
}
