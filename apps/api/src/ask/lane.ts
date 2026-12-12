import type { Clock } from './clock';

/**
 * Lane G: the single generation slot and its admission control (ADR-021,
 * system-design 4.1 and 4.2). `api` is the only gatekeeper of llama-server: it never
 * sends a second concurrent generation, for /api/ask and /internal/answer alike.
 *
 * - Admission (`admit`) happens before any model work. An admitted ask holds a ticket
 *   from retrieval to the end of its llm stream. At most 1 + queueMax tickets exist
 *   (running + waiting + retrieving); beyond that, or when the estimated wait exceeds
 *   maxWaitMs, the caller answers 503 with Retry-After = the estimate.
 * - `acquire` waits FIFO for the slot, reports the queue position, gives up at the
 *   wait deadline or when the ask's signal aborts (the ticket leaves the queue).
 * - Job time is a moving average of measured slot holds, used for ETAs.
 */
export type Admission =
  { ok: true; ticket: Ticket } | { ok: false; retryAfterS: number; reason: 'full' | 'wait' };

interface Waiter {
  ticket: Ticket;
  grant: () => void;
  onPosition: (position: number, etaS: number) => void;
}

export class QueueTimeout extends Error {}
export class Aborted extends Error {}

export class Ticket {
  private done = false;
  heldSince: number | null = null;

  constructor(private readonly lane: GenerationLane) {}

  /** Waits for the slot. Resolves once this ticket holds it. */
  acquire(
    signal: AbortSignal,
    onPosition: (position: number, etaS: number) => void,
  ): Promise<void> {
    return this.lane.acquire(this, signal, onPosition);
  }

  /** Ends the ticket: frees the slot if held, leaves the count. Idempotent. */
  release(): void {
    if (this.done) return;
    this.done = true;
    this.lane.release(this);
  }
}

export class GenerationLane {
  private tickets = 0;
  private holder: Ticket | null = null;
  private waiters: Waiter[] = [];
  private avgJobMs: number;

  constructor(
    private readonly clock: Clock,
    private readonly queueMax: number,
    private readonly maxWaitMs: number,
    initialJobMs: number,
  ) {
    this.avgJobMs = initialJobMs;
  }

  /** Estimated wait for a NEW ask: every ticket ahead of it is one job. */
  estimateWaitMs(): number {
    let ms = this.tickets * this.avgJobMs;
    if (this.holder?.heldSince != null) {
      const elapsed = this.clock.now() - this.holder.heldSince;
      ms -= Math.min(elapsed, this.avgJobMs);
    }
    return Math.max(0, ms);
  }

  private retryAfterS(): number {
    return Math.min(120, Math.max(1, Math.ceil(Math.max(this.estimateWaitMs(), 1000) / 1000)));
  }

  admit(): Admission {
    if (this.tickets >= 1 + this.queueMax) {
      return { ok: false, retryAfterS: this.retryAfterS(), reason: 'full' };
    }
    if (this.estimateWaitMs() > this.maxWaitMs) {
      return { ok: false, retryAfterS: this.retryAfterS(), reason: 'wait' };
    }
    this.tickets += 1;
    return { ok: true, ticket: new Ticket(this) };
  }

  stats(): { tickets: number; waiting: number; running: boolean; avgJobMs: number } {
    return {
      tickets: this.tickets,
      waiting: this.waiters.length,
      running: this.holder !== null,
      avgJobMs: Math.round(this.avgJobMs),
    };
  }

  acquire(
    ticket: Ticket,
    signal: AbortSignal,
    onPosition: (position: number, etaS: number) => void,
  ): Promise<void> {
    if (signal.aborted) return Promise.reject(new Aborted());
    if (this.holder === null && this.waiters.length === 0) {
      this.grant(ticket);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => {
        this.removeWaiter(ticket);
        reject(new QueueTimeout());
      }, this.maxWaitMs);
      const onAbort = () => {
        clearTimeout(deadline);
        this.removeWaiter(ticket);
        reject(new Aborted());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.push({
        ticket,
        onPosition,
        grant: () => {
          clearTimeout(deadline);
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
      });
      this.announce();
    });
  }

  release(ticket: Ticket): void {
    this.tickets = Math.max(0, this.tickets - 1);
    this.removeWaiter(ticket);
    if (this.holder !== ticket) return;
    if (ticket.heldSince !== null) {
      const job = this.clock.now() - ticket.heldSince;
      this.avgJobMs = 0.7 * this.avgJobMs + 0.3 * job;
    }
    this.holder = null;
    const next = this.waiters.shift();
    if (next) {
      this.grant(next.ticket);
      next.grant();
    }
    this.announce();
  }

  private grant(ticket: Ticket): void {
    this.holder = ticket;
    ticket.heldSince = this.clock.now();
  }

  private removeWaiter(ticket: Ticket): void {
    const i = this.waiters.findIndex((w) => w.ticket === ticket);
    if (i >= 0) {
      this.waiters.splice(i, 1);
      this.announce();
    }
  }

  /** Tell every waiter its position (1 = next) and ETA. */
  private announce(): void {
    const running =
      this.holder?.heldSince != null
        ? Math.max(0, this.avgJobMs - (this.clock.now() - this.holder.heldSince))
        : 0;
    this.waiters.forEach((w, i) => {
      const etaS = Math.ceil((running + i * this.avgJobMs) / 1000);
      w.onPosition(i + 1, etaS);
    });
  }
}
