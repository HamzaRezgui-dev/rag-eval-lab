import type { NestExpressApplication } from '@nestjs/platform-express';

/** Settings shared by main.ts and the e2e tests. */
export function configureApp(app: NestExpressApplication): NestExpressApplication {
  app.disable('x-powered-by');
  // JSON only, 16 KB cap (threat model DOS-6/DOS-9). No urlencoded or text parsers.
  app.useBodyParser('json', { limit: '16kb' });
  app.enableShutdownHooks();
  return app;
}
