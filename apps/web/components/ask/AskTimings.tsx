import type { AskTimings as AskTimingsData } from '@/lib/ask';
import { fmtMs } from '../Timings';

function fmtS(ms: number): string {
  return ms < 1000 ? fmtMs(ms) : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

function fmtRate(v: number): string {
  return `${v < 100 ? v.toFixed(1) : Math.round(v)} tok/s`;
}

interface Row {
  key: string;
  label: string;
  value: string;
  source: string;
}

/** Rows for the timings that exist in this done event; a stage that did not run is
 * null in the contract and simply left out (never shown as 0 or guessed). */
export function timingRows(t: AskTimingsData): Row[] {
  const rows: Row[] = [];
  if (t.retrievalMs !== null) {
    rows.push({
      key: 'retrieval',
      label: 'Retrieval',
      value: fmtMs(t.retrievalMs),
      source: 'ml-serve',
    });
  }
  if (t.queueMs !== null) {
    rows.push({ key: 'queue', label: 'Queue wait', value: fmtS(t.queueMs), source: 'api' });
  }
  if (t.ttftMs !== null) {
    rows.push({
      key: 'ttft',
      label: 'Time to first token',
      value: fmtS(t.ttftMs),
      source: 'api clock',
    });
  }
  if (t.promptTokens !== null || t.promptMs !== null || t.promptTokS !== null) {
    const parts = [
      t.promptTokens !== null ? `${t.promptTokens} tokens` : null,
      t.promptMs !== null ? fmtS(t.promptMs) : null,
      t.promptTokS !== null ? fmtRate(t.promptTokS) : null,
    ].filter((p): p is string => p !== null);
    rows.push({ key: 'prompt', label: 'Prompt', value: parts.join(', '), source: 'llama.cpp' });
  }
  if (t.genTokens !== null || t.genMs !== null || t.genTokS !== null) {
    const parts = [
      t.genTokens !== null ? `${t.genTokens} tokens` : null,
      t.genMs !== null ? fmtS(t.genMs) : null,
      t.genTokS !== null ? fmtRate(t.genTokS) : null,
    ].filter((p): p is string => p !== null);
    rows.push({ key: 'gen', label: 'Generation', value: parts.join(', '), source: 'llama.cpp' });
  }
  return rows;
}

/** Timings of one ask, from the done event: prompt and generation numbers are
 * llama-server's own `timings`, TTFT is measured by api, retrieval by ml-serve. */
export function AskTimings({ timings }: { timings: AskTimingsData }) {
  const rows = timingRows(timings);
  if (rows.length === 0) return null;
  return (
    <section className="ask-timings" aria-labelledby="ask-timings-h" data-testid="ask-timings">
      <h3 id="ask-timings-h" className="h3">
        Timings
      </h3>
      <dl className="timings">
        {rows.map((r) => (
          <div key={r.key} className="stage" data-stage={r.key} data-source={r.source}>
            <dt>{r.label}</dt>
            <dd>{r.value}</dd>
          </div>
        ))}
      </dl>
      {rows.some((r) => r.key !== 'retrieval') ? (
        <p className="hint">
          Prompt and generation figures are llama.cpp&apos;s own timings for this request (prompt
          tokens exclude the reused prefix). Time to first token is measured by the api, retrieval
          by ml-serve. CPU only, one generation at a time.
        </p>
      ) : (
        <p className="hint">Measured by ml-serve. The model did not run for this question.</p>
      )}
    </section>
  );
}
