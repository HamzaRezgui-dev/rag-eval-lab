'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import {
  METHODS,
  bothFound,
  fmtShare,
  keywordHurts,
  methodRuns,
  type MethodRuns,
} from '@/lib/methods';

const BAR_LABEL = { dense: 'Search by meaning', hybrid: 'Both combined', fts: 'Keyword search' };

/**
 * The main result, from the stored runs of the served data. It is an extra on this page: if
 * the runs cannot be loaded or a method is missing, the section is left out.
 */
export function HomeFinding() {
  const [runs, setRuns] = useState<MethodRuns | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    api.latestRuns('dev2000', ctrl.signal).then(
      (res) => setRuns(methodRuns(res.items)),
      () => undefined,
    );
    return () => ctrl.abort();
  }, []);

  if (!runs || METHODS.some((m) => bothFound(runs[m], 'overall', 10) === undefined)) return null;
  const hurts = keywordHurts(runs);
  const n = runs.dense?.nQuestions.toLocaleString('en-US');

  return (
    <section className="finding" aria-labelledby="finding-h" data-testid="finding">
      <div className="wrap section">
        <div>
          <h2 id="finding-h">
            {hurts
              ? 'Adding keyword search made the results worse'
              : 'Three ways to search, measured'}
          </h2>
          {hurts && (
            <p className="lead">
              Combining two search methods is a common way to improve results. Here it did the
              opposite: mixing in this keyword search pushed needed passages out of the top 10.
            </p>
          )}
          <p className="hint">Share of {n} questions with both passages in the top 10.</p>
        </div>
        <ul className="big-bars">
          {METHODS.map((m) => {
            const v = bothFound(runs[m], 'overall', 10) as number;
            return (
              <li key={m}>
                {BAR_LABEL[m]}
                <span className="bar">
                  <span className={`fill c-${m}`} style={{ width: `${v * 100}%` }} />
                  <strong>{fmtShare(v)}</strong>
                </span>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
