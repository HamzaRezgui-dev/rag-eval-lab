import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { OpenAPIObject } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { buildOpenApiDocument, serializeOpenApi } from './openapi';

// apps/api/openapi.json is the contract web's client is checked against. It must be the
// document the code generates; `npm run openapi` rewrites it.
const COMMITTED = join(__dirname, '..', 'openapi.json');

describe('OpenAPI document', () => {
  let app: INestApplication;
  let doc: OpenAPIObject;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    doc = buildOpenApiDocument(app);
  });

  afterAll(async () => {
    await app.close();
  });

  it('matches the committed openapi.json (run `npm run openapi` after an api change)', () => {
    expect(readFileSync(COMMITTED, 'utf8')).toBe(serializeOpenApi(doc));
  });

  it('documents every public route', () => {
    const routes = Object.entries(doc.paths).flatMap(([path, ops]) =>
      Object.keys(ops).map((m) => `${m.toUpperCase()} ${path}`),
    );
    expect(routes.sort()).toEqual(
      [
        'GET /health',
        'GET /health/live',
        'POST /api/search',
        'POST /api/ask',
        'GET /api/questions',
        'GET /api/questions/{id}',
        'GET /api/runs',
        'GET /api/runs/latest',
        'GET /api/runs/compare',
        'GET /api/runs/{id}',
        'GET /api/runs/{id}/results',
      ].sort(),
    );
  });

  it('documents the {code, message} error body on every error response', () => {
    for (const [path, ops] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(ops as Record<string, { responses: object }>)) {
        for (const [status, r] of Object.entries(op.responses)) {
          if (Number(status) < 400 || path === '/health') continue;
          const schema = (r as { content: Record<string, { schema: { $ref: string } }> }).content[
            'application/json'
          ].schema;
          expect({ at: `${method} ${path} ${status}`, ref: schema.$ref }).toEqual({
            at: `${method} ${path} ${status}`,
            ref: '#/components/schemas/ErrorBody',
          });
        }
      }
    }
  });

  it('documents the ask stream payloads and never the internal route (EXP-7)', () => {
    const schemas = Object.keys(doc.components?.schemas ?? {});
    for (const name of [
      'AskAcceptedEvent',
      'AskRetrievalEvent',
      'AskQueuedEvent',
      'AskGeneratingEvent',
      'AskTokenEvent',
      'AskDoneEvent',
      'AskErrorEvent',
    ]) {
      expect(schemas).toContain(name);
    }
    expect(Object.keys(doc.paths).filter((p) => p.startsWith('/internal'))).toEqual([]);
    const ask = doc.paths['/api/ask'].post as { responses: Record<string, { content: object }> };
    expect(Object.keys(ask.responses['200'].content)).toEqual(['text/event-stream']);
    const timings = (doc.components?.schemas?.AskTimingsDto as { properties: object }).properties;
    // PRIV-5: no cached-token count in the public timings
    expect(Object.keys(timings).sort()).toEqual(
      [
        'retrievalMs',
        'queueMs',
        'ttftMs',
        'promptTokens',
        'promptMs',
        'promptTokS',
        'genTokens',
        'genMs',
        'genTokS',
      ].sort(),
    );
  });

  it('states the pagination and cutoff bounds (DOS-7)', () => {
    const params = (path: string) =>
      (doc.paths[path].get?.parameters ?? []) as {
        name: string;
        schema: { maximum?: number; minimum?: number };
      }[];
    const byName = (path: string, name: string) => params(path).find((p) => p.name === name);
    expect(byName('/api/runs', 'pageSize')?.schema).toMatchObject({ minimum: 1, maximum: 50 });
    expect(byName('/api/runs/{id}/results', 'pageSize')?.schema).toMatchObject({ maximum: 50 });
    expect(byName('/api/runs/{id}/results', 'k')?.schema).toMatchObject({
      minimum: 1,
      maximum: 20,
    });
  });
});
