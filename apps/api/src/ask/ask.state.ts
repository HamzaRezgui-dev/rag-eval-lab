import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config';
import { CircuitBreaker } from './breaker';
import { DailyCaps } from './caps';
import { CLOCK, type Clock } from './clock';
import { GenerationLane } from './lane';

/**
 * In-memory state of the ask path, one instance per api process (ADR-018): lane G,
 * the llm circuit breaker, the daily caps and the per-client in-flight set. Shared by
 * /api/ask and /internal/answer, so the eval waits in the same queue as the demo.
 */
@Injectable()
export class AskState {
  readonly lane: GenerationLane;
  readonly breaker: CircuitBreaker;
  readonly caps: DailyCaps;
  private readonly inFlight = new Set<string>();

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(CLOCK) readonly clock: Clock,
  ) {
    const a = config.ask;
    this.lane = new GenerationLane(clock, a.queueMax, a.maxWaitMs, a.initialJobMs);
    this.breaker = new CircuitBreaker(clock, a.breakerThreshold, a.breakerOpenMs);
    this.caps = new DailyCaps(clock, a.dailyPerClient, a.dailyGlobal);
  }

  /** One ask in flight per client key (429 ask_in_progress otherwise). */
  tryEnter(key: string): boolean {
    if (this.inFlight.has(key)) return false;
    this.inFlight.add(key);
    return true;
  }

  leave(key: string): void {
    this.inFlight.delete(key);
  }
}
