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
