import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RELEVANCE_GATE, gateThreshold } from './relevance-gate';

/** The committed measurement (`ml eval relevance`, ADR-044). */
const REPORT = join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  'eval',
  'reports',
  'dev2000',
  'gen200',
  'relevance-gate.json',
);

interface ConfigResult {
  threshold: number;
  threshold_no_slack: number;
  slack_steps: number;
  gen200_min: number;
  gen200_below: number;
  offtopic_below: number;
  distribution: { gen200: { n: number; n_no_results: number } };
}
const measured = JSON.parse(readFileSync(REPORT, 'utf8')) as {
  subset: string;
  k: number;
  slack_steps: number;
  configs: Record<string, ConfigResult>;
};

describe('relevance gate thresholds = the measured gen200 calibration (PI-6, ADR-044)', () => {
  it('is measured, on the served dev2000 corpus at the default k_gen', () => {
    expect(RELEVANCE_GATE.status).toBe('measured');
    expect(RELEVANCE_GATE.measuredOn).toContain('eval/reports/dev2000/gen200/relevance-gate.json');
    expect(measured.subset).toBe('dev2000');
    expect(measured.k).toBe(3);
    // ADR-044 amendment (2026-12-12): one step of slack below the strict rounding
    expect(measured.slack_steps).toBe(1);
  });

  it.each(['fts', 'dense', 'hybrid'] as const)(
    '%s: no gen200 question falls below its threshold',
    (config) => {
      const m = measured.configs[config];
      expect(m.distribution.gen200.n).toBe(200);
      expect(m.distribution.gen200.n_no_results).toBe(0);
      const t = RELEVANCE_GATE.minTop1Score[config];
      if (t === null || t === undefined) {
        // left off on purpose: the measured threshold would not stop a single off-topic ask
        expect(m.offtopic_below).toBe(0);
        return;
      }
      expect(t).toBe(m.threshold);
      expect(m.slack_steps).toBe(measured.slack_steps);
      expect(t).toBeLessThan(m.threshold_no_slack);
      expect(t).toBeLessThan(m.gen200_min);
      expect(m.gen200_below).toBe(0);
    },
  );
});

describe('gateThreshold', () => {
  it('applies to free text only, and only when the gate is on', () => {
    const dense = RELEVANCE_GATE.minTop1Score.dense ?? null;
    expect(dense).not.toBeNull();
    expect(gateThreshold(true, 'dense', false)).toBe(dense);
    expect(gateThreshold(true, 'dense', true)).toBeNull(); // dataset questions always generate
    expect(gateThreshold(false, 'dense', false)).toBeNull(); // RELEVANCE_GATE=off
    expect(gateThreshold(true, 'hybrid_rerank', false)).toBeNull(); // offline-only config
  });
});
