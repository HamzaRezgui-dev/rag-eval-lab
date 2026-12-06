import { loadConfig } from './config';

describe('loadConfig', () => {
  it('never treats offline-only or unknown configs as live', () => {
    const c = loadConfig({ LIVE_CONFIGS: 'fts, hybrid_rerank,dense:granite,bogus,dense' });
    expect(c.liveConfigs).toEqual(['fts', 'dense']);
  });

  it('defaults', () => {
    const c = loadConfig({});
    expect(c.liveConfigs).toEqual(['fts']);
    expect(c.mlTimeoutMs).toBe(2000);
    expect(c.unknownClientLimitPerMin).toBeLessThan(c.searchLimitPerMin);
  });
});

describe('SERVE_SUBSET (shared with ml-serve, ADR-036)', () => {
  it('unset or blank means "exactly one ready corpus"', () => {
    expect(loadConfig({}).serveSubset).toBeNull();
    expect(loadConfig({ SERVE_SUBSET: '  ' }).serveSubset).toBeNull();
  });

  it.each(['ci', 'dev2000', 'full'])('accepts %s', (v) => {
    expect(loadConfig({ SERVE_SUBSET: ` ${v} ` }).serveSubset).toBe(v);
  });

  it.each(['CI', 'dev', 'gen200', "ci' OR 1=1"])('refuses %p at startup', (v) => {
    expect(() => loadConfig({ SERVE_SUBSET: v })).toThrow(/SERVE_SUBSET must be one of/);
  });
});
