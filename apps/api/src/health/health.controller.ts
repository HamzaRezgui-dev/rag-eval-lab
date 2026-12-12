import { Controller, Get, Inject, Res } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiResponse, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import type { Pool } from 'pg';
import { ApiErrors } from '../common/api-docs';
import { APP_CONFIG, type AppConfig } from '../config';
import { PG_POOL } from '../db/db.module';
import { FETCH, type FetchFn } from '../search/ml.client';
import { AskState } from '../ask/ask.state';
import { LlmClient } from '../ask/llm.client';

export type LlmState = 'ok' | 'degraded' | 'down' | 'not_configured';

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

export type MlState = 'ok' | 'degraded' | 'down';

/**
 * ml-serve readiness from its /health: 200 {status: "ok"} is ok; 503 with a JSON body
 * {status: "degraded", ...} means it answers but cannot serve everything yet (model
 * loading or failed, db down, no or ambiguous corpus); anything else is down. Only the
 * state is reported: ml's `problems`, `configs` and `corpus` stay internal (EXP-8).
 */
export async function mlStateOf(r: globalThis.Response): Promise<MlState> {
  const body: unknown = await r.json().catch(() => null);
  const status = (body as { status?: unknown } | null)?.status;
  if (r.status === 200 && status === 'ok') return 'ok';
  if ((r.status === 200 || r.status === 503) && status === 'degraded') return 'degraded';
  return 'down';
}

class HealthDeps {
  @ApiProperty({ enum: ['ok', 'down'] })
  db: string;

  @ApiProperty({
    enum: ['ok', 'degraded', 'down'],
    description: 'degraded: ml answers but cannot serve every config yet (e.g. model loading).',
  })
  ml: MlState;

  @ApiProperty({
    enum: ['ok', 'degraded', 'down', 'not_configured'],
    description:
      'degraded: llm answers /health but its circuit breaker is open. not_configured: Ask ' +
      'is not enabled on this deployment. Nothing else about llm is relayed (DOS-12(4)).',
  })
  llm: LlmState;
}

export class HealthBody {
  @ApiProperty({ enum: ['ok', 'degraded'] })
  status: string;

  @ApiProperty({ type: HealthDeps })
  deps: HealthDeps;
}

export class LiveBody {
  @ApiProperty({ enum: ['ok'] })
  status: string;
}

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(FETCH) private readonly fetchFn: FetchFn,
    private readonly llm: LlmClient,
    private readonly askState: AskState,
  ) {}

  /** Liveness: no dependencies, never throttled (Docker HEALTHCHECK uses it). */
  @SkipThrottle()
  @Get('live')
  @ApiOperation({ summary: 'Liveness, no dependencies (Docker HEALTHCHECK).' })
  @ApiResponse({ status: 200, type: LiveBody })
  live() {
    return { status: 'ok' };
  }

  /** Readiness: 200 only if db answers within 500 ms; ml reported, not fatal.
   * Public through web's /api/health, and it costs a pool connection, so it gets the
   * normal read limit (S2). */
  @Get()
  @ApiOperation({ summary: 'Readiness: 200 if the database answers; ml is reported only.' })
  @ApiResponse({ status: 200, type: HealthBody })
  @ApiResponse({ status: 503, type: HealthBody, description: 'Database unreachable.' })
  @ApiErrors(429)
  async health(@Res({ passthrough: true }) res: Response): Promise<HealthBody> {
    const db = await within(500, this.pool.query('SELECT 1'))
      .then(() => 'ok')
      .catch(() => 'down');
    const ml = await within(
      500,
      this.fetchFn(`${this.config.mlUrl}/health`, { signal: AbortSignal.timeout(500) }).then(
        mlStateOf,
      ),
    ).catch((): MlState => 'down');
    const llm: LlmState = !this.config.ask.enabled
      ? 'not_configured'
      : (await this.llm.health())
        ? this.askState.breaker.state() === 'closed'
          ? 'ok'
          : 'degraded'
        : 'down';
    res.status(db === 'ok' ? 200 : 503);
    return { status: db === 'ok' ? 'ok' : 'degraded', deps: { db, ml, llm } };
  }
}
