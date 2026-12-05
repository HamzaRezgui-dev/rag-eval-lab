import { Global, Inject, Logger, Module, OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';

export const PG_POOL = Symbol('PG_POOL');

/** node-postgres pool. Connection settings come from PGHOST, PGUSER, PGPASSWORD,
 * PGDATABASE (libpq-compatible env vars); the role is read-only (api_ro). */
export function createPool(): Pool {
  const pool = new Pool({
    max: 4,
    maxLifetimeSeconds: 60,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 1_000,
    application_name: 'api',
  });
  const logger = new Logger('PgPool');
  pool.on('error', (err) => logger.warn({ event: 'pg_pool_error', type: err.name }));
  return pool;
}

@Global()
@Module({
  providers: [{ provide: PG_POOL, useFactory: createPool }],
  exports: [PG_POOL],
})
export class DbModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end().catch(() => undefined);
  }
}
