import type { RetrievalConfig } from '../config';

/**
 * Relevance gate for FREE-TEXT asks only (threat model PI-6; Hamza 2026-12-10, Q-M4-3).
 * When the top-1 retrieval score of a free-text ask is below the threshold of its config,
 * no generation runs: the client gets the passages and `done {outcome: "low_relevance"}`.
 * Dataset questions (questionId) always generate.
 *
 * MEASURED (ADR-044, `ml eval relevance`, 2026-12-12): top-1 scores of ml-serve at k 3 for
 * the 200 gen200 questions asked as free text, on the served dev2000 corpus. Each value is
 * the gen200 minimum rounded down to two significant digits, strictly below it, then one
 * more step of that second digit as slack (ADR-044 amendment, Hamza 2026-12-12: dense
 * 0.61 left only 0.0017 over the gen200 minimum). No gen200 question is gated
 * (relevance-gate.spec.ts checks this against the committed measurement). Scores are per
 * config and not comparable across configs (fts: ts_rank_cd, dense: cosine, hybrid: RRF).
 * - dense 0.60: gen200 min 0.611671 (margin 0.0117); stops 29 of 40 off-topic asks; 4 of
 *   the 1,800 other dev2000 questions would be gated if typed as free text.
 * - fts 0.58: gen200 min 0.6 (margin 0.02); stops 10 of 40 (2 more retrieve nothing); 5 of
 *   the 1,800 other questions gated. Same counts as at 0.59 (the 38 off-topic fts scores
 *   are multiples of 0.1, so 0.58 and 0.59 split them identically).
 * - hybrid null (off): an RRF score depends on ranks only (top-1 between 1/61 and 2/61), so
 *   the threshold below the gen200 minimum (0.015) stops none of the 40 off-topic asks.
 * Re-measure when the served corpus changes (production serves `full`).
 * Switch off at runtime with RELEVANCE_GATE=off.
 */
export const RELEVANCE_GATE: {
  status: 'placeholder' | 'measured';
  measuredOn: string | null;
  minTop1Score: Partial<Record<RetrievalConfig, number | null>>;
} = {
  status: 'measured',
  measuredOn: 'eval/reports/dev2000/gen200/relevance-gate.json (dev2000, k 3, 2026-12-12)',
  minTop1Score: { fts: 0.58, dense: 0.6, hybrid: null },
};

/** The threshold that applies, or null when the gate is off for this ask. */
export function gateThreshold(
  enabled: boolean,
  config: RetrievalConfig,
  isDatasetQuestion: boolean,
): number | null {
  if (!enabled || isDatasetQuestion) return null;
  const v = RELEVANCE_GATE.minTop1Score[config];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
