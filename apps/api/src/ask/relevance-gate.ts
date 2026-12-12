import type { RetrievalConfig } from '../config';

/**
 * Relevance gate for FREE-TEXT asks only (threat model PI-6; Hamza 2026-12-10, Q-M4-3).
 * When the top-1 retrieval score of a free-text ask is below the threshold of its config,
 * no generation runs: the client gets the passages and `done {outcome: "low_relevance"}`.
 * Dataset questions (questionId) always generate.
 *
 * PLACEHOLDER: no threshold is measured yet, so the gate is OFF for every config (null).
 * The data-engineer sets each value below the minimum top-1 score of the stored gen200
 * retrieval run of that config (so no gen200 question is ever gated), records the run id
 * in `measuredOn`, and adds the unit test that checks it. Scores are per config and not
 * comparable across configs (fts: ts_rank_cd, dense: cosine, hybrid: RRF).
 * Switch off at runtime with RELEVANCE_GATE=off.
 */
export const RELEVANCE_GATE: {
  status: 'placeholder' | 'measured';
  measuredOn: string | null;
  minTop1Score: Partial<Record<RetrievalConfig, number | null>>;
} = {
  status: 'placeholder',
  measuredOn: null,
  minTop1Score: { fts: null, dense: null, hybrid: null },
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
