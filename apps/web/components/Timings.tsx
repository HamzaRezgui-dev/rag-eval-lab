import type { SearchTimings } from '@/lib/types';

// Stage order of the live pipeline. Only the stages the config ran are present in the
// API response (fts: fts; dense: embed, dense; hybrid: embed, fts, dense, fuse).
const STAGES: [keyof SearchTimings, string][] = [
  ['embed', 'Query embedding'],
  ['fts', 'Full-text search'],
  ['dense', 'Vector search'],
  ['fuse', 'RRF fusion'],
  ['total', 'Total'],
];

export function fmtMs(v: number): string {
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`;
}

/** Per-stage retrieval timings, as measured in ml-serve for this request. */
export function Timings({ timings }: { timings: SearchTimings }) {
  const present = STAGES.filter(([key]) => typeof timings[key] === 'number');
  return (
    <dl
      className="timings"
      aria-label="Retrieval timings (measured in ml-serve)"
      data-testid="timings"
    >
      {present.map(([key, label]) => (
        <div key={key} className={key === 'total' ? 'stage total' : 'stage'} data-stage={key}>
          <dt>{label}</dt>
          <dd>{fmtMs(timings[key] as number)}</dd>
        </div>
      ))}
    </dl>
  );
}
