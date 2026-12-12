import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Pool } from 'pg';
import { PG_POOL } from '../db/db.module';
import type { AskTimings } from './ask.types';
import { utcDay } from './clock';

/**
 * One row per ask in public.request_timing (plan section 7): config, k, numeric timings
 * and the status code. Never question or answer text, never chunk ids, never an IP
 * (PRIV-1, PRIV-4). Fire and forget: a failed insert never fails an ask. Rows older than
 * 30 days are deleted once per UTC day (the retention the migration promises).
 */
@Injectable()
export class RequestTimingRepository {
  private readonly logger = new Logger('RequestTiming');
  private lastPurgeDay = '';

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  record(config: string, k: number, timings: AskTimings, status: string, nowMs = Date.now()): void {
    const numeric: Record<string, number> = {};
    for (const [key, v] of Object.entries(timings)) {
      if (typeof v === 'number' && Number.isFinite(v)) numeric[key] = v;
    }
    this.pool
      .query(
        'INSERT INTO public.request_timing (config, k, timings, status) VALUES ($1, $2, $3::jsonb, $4)',
        [config, k, JSON.stringify(numeric), status],
      )
      .catch((err: Error) => this.logger.warn({ event: 'request_timing_failed', type: err.name }));
    const day = utcDay(nowMs);
    if (day !== this.lastPurgeDay) {
      this.lastPurgeDay = day;
      this.pool
        .query("DELETE FROM public.request_timing WHERE created_at < now() - interval '30 days'")
        .catch((err: Error) =>
          this.logger.warn({ event: 'request_timing_purge_failed', type: err.name }),
        );
    }
  }
}
