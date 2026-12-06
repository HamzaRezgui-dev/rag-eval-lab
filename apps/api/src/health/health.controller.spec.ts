import { mlStateOf } from './health.controller';

const res = (status: number, body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

// ml-serve /health (M3): {status, modelsLoaded, db, corpus, problems?, configs}; 200 when
// everything is servable, 503 + status "degraded" while the model loads or a corpus is
// missing (apps/ml/src/rag_eval_ml/api/app.py, readiness()).
describe('mlStateOf', () => {
  it('ok: 200 with status ok', async () => {
    const body = {
      status: 'ok',
      modelsLoaded: ['bge-small-en-v1.5'],
      db: true,
      corpus: 'ci',
      configs: { fts: { hash: 'x' } },
    };
    await expect(mlStateOf(res(200, body))).resolves.toBe('ok');
  });

  it('degraded: 503 with status degraded (model loading, no corpus, ...)', async () => {
    const body = {
      status: 'degraded',
      modelsLoaded: [],
      db: true,
      corpus: null,
      problems: ['corpus_ambiguous', 'model_loading'],
    };
    await expect(mlStateOf(res(503, body))).resolves.toBe('degraded');
  });

  it.each([
    ['500', res(500, { status: 'degraded' })],
    ['200 without a status', res(200, {})],
    ['200 with HTML', res(200, '<html>')],
    ['404 (route missing)', res(404, { code: 'not_found' })],
    ['503 with a non-JSON body', res(503, 'Service Unavailable')],
  ])('down: %s', async (_n, r) => {
    await expect(mlStateOf(r)).resolves.toBe('down');
  });
});
