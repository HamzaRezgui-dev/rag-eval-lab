import type { Clock } from './clock';

/**
 * Circuit breaker for llm (system-design 4.3, threat model DOS-12).
 *
 * Only llm-health signals are failures (`recordFailure`): connection refused/reset, an
 * HTTP 5xx or auth failure from llm, a stream that ends without its final chunk, a
 * stream silent for longer than the idle timeout (no tokens, no progress, no SSE ping).
 * Client aborts, invalid_output, truncated, our own deadlines while llm keeps pinging,
 * and 4xx caused by our request are never recorded: callers decide, this class counts.
 *
 * closed --(threshold consecutive failures)--> open --(openMs)--> half-open:
 * the next caller runs ONE probe (GET /health, never a generation); success closes,
 * failure re-opens for another openMs. Callers arriving during the probe are refused.
 */
export type BreakerState = 'closed' | 'open' | 'half_open';

export type BreakerDecision = { ok: true } | { ok: false; retryAfterS: number };

export class CircuitBreaker {
  private failures = 0;
  private openedAt: number | null = null;
  private probing = false;

  constructor(
    private readonly clock: Clock,
    private readonly threshold: number,
    private readonly openMs: number,
  ) {}

  state(): BreakerState {
    if (this.openedAt === null) return 'closed';
    return this.clock.now() - this.openedAt >= this.openMs ? 'half_open' : 'open';
  }

  /** Seconds the breaker stays open (for Retry-After); 0 if closed. */
  remainingS(): number {
    if (this.openedAt === null) return 0;
    return Math.max(1, Math.ceil((this.openedAt + this.openMs - this.clock.now()) / 1000));
  }

  /** May a generation start now? In half-open, runs the probe first. */
  async check(probe: () => Promise<boolean>): Promise<BreakerDecision> {
    const st = this.state();
    if (st === 'closed') return { ok: true };
    if (st === 'open' || this.probing) return { ok: false, retryAfterS: this.remainingS() };
    this.probing = true;
    try {
      const healthy = await probe().catch(() => false);
      if (healthy) {
        this.reset();
        return { ok: true };
      }
      this.openedAt = this.clock.now();
      return { ok: false, retryAfterS: this.remainingS() };
    } finally {
      this.probing = false;
    }
  }

  recordSuccess(): void {
    this.reset();
  }

  recordFailure(): void {
    this.failures += 1;
    if (this.openedAt !== null || this.failures >= this.threshold) {
      this.openedAt = this.clock.now();
    }
  }

  private reset(): void {
    this.failures = 0;
    this.openedAt = null;
  }
}
