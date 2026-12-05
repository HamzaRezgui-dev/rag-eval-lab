import { Controller, Get, Inject, Res } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import type { Pool } from 'pg';
import { APP_CONFIG, type AppConfig } from '../config';
import { PG_POOL } from '../db/db.module';
import { FETCH, type FetchFn } from '../search/ml.client';

async function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

@Controller('health')
export class HealthController {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(FETCH) private readonly fetchFn: FetchFn,
  ) {}

  /** Liveness: no dependencies, never throttled (Docker HEALTHCHECK uses it). */
  @SkipThrottle()
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /** Readiness: 200 only if db answers within 500 ms; ml reported, not fatal.
   * Public through web's /api/health, and it costs a pool connection, so it gets the
   * normal read limit (S2). */
  @Get()
  async health(@Res({ passthrough: true }) res: Response) {
    const db = await within(500, this.pool.query('SELECT 1'))
      .then(() => 'ok')
      .catch(() => 'down');
    const ml = await this.fetchFn(`${this.config.mlUrl}/health/live`, {
      signal: AbortSignal.timeout(500),
    })
      .then((r) => (r.ok ? 'ok' : 'down'))
      .catch(() => 'down');
    res.status(db === 'ok' ? 200 : 503);
    return { status: db === 'ok' ? 'ok' : 'degraded', deps: { db, ml, llm: 'not_configured' } };
  }
}
