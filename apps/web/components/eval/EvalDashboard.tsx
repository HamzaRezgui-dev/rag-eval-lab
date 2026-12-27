'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api, isAbort } from '@/lib/api';
import {
  GROUPS,
  GROUP_LABEL,
  HEADLINE_METRICS,
  METRIC_HELP,
  fmtDate,
  fmtMetric,
  groupValue,
  metricLabel,
  runLabel,
  shortVersion,
} from '@/lib/metrics';
import { CHART_KS, bothHit, chartK, meaningWins, methodRuns, type ChartK } from '@/lib/methods';
import { SUBSETS } from '@/lib/params';
import type { Group, RunSummary, Subset } from '@/lib/types';
import { ErrorNotice } from '../ErrorNotice';
import { PageHead } from '../PageHead';
import { fmtMs } from '../Timings';
import { EvalCharts } from './EvalCharts';
import { OFFLINE_NOTE, RunName, hostLabel } from './RunBadges';

type State =
  | { status: 'loading' }
  | { status: 'error'; error: unknown }
  | { status: 'ready'; runs: RunSummary[] };

const SUBSET_LABEL: Record<string, string> = {
  dev2000: 'dev2000 (2,000 questions)',
  full: 'full (validation split)',
  ci: 'ci (CI fixture)',
};

function syncUrl(subset: Subset, metric: string) {
  const url = new URL(window.location.href);
  url.search = new URLSearchParams({ subset, metric }).toString();
  window.history.replaceState(null, '', url);
}

/** n per group if every run agrees on it (same subset), else null. */
function sharedN(runs: RunSummary[], group: Group): number | null {
  const ns = new Set(runs.map((r) => groupValue(r.metrics, group, 'n')));
  if (ns.size !== 1) return null;
  const [n] = ns;
  return typeof n === 'number' ? n : null;
}

function sortRuns(runs: RunSummary[], metric: string): RunSummary[] {
  return [...runs].sort((a, b) => {
    const va = groupValue(a.metrics, 'overall', metric) ?? -1;
    const vb = groupValue(b.metrics, 'overall', metric) ?? -1;
    if (va !== vb) return vb - va;
    return `${a.configName} ${a.searchMode}`.localeCompare(`${b.configName} ${b.searchMode}`);
  });
}

function MetricCell({ value, best }: { value: number | undefined; best: boolean }) {
  return (
    <td className={best ? 'num best' : 'num'}>
      <span className="val">{fmtMetric(value)}</span>
      {typeof value === 'number' && (
        <span className="track" aria-hidden="true">
          <span className="fill" style={{ width: `${Math.max(0, Math.min(1, value)) * 100}%` }} />
        </span>
      )}
      {best && <span className="sr-only"> (best)</span>}
    </td>
  );
}

export function EvalDashboard({
  initialSubset,
  initialMetric,
}: {
  initialSubset: Subset;
  initialMetric: string;
}) {
  const [subset, setSubset] = useState<Subset>(initialSubset);
  const [metric, setMetric] = useState(initialMetric);
  const [group, setGroup] = useState<Group>('overall');
  const [cutoff, setCutoff] = useState<ChartK>(chartK(initialMetric) ?? 10);
  const [state, setState] = useState<State>({ status: 'loading' });
  const [selected, setSelected] = useState<string[]>([]);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const ctrl = new AbortController();
    // Every subset at once: the menu has to know which ones have runs.
    api.latestRuns(undefined, ctrl.signal).then(
      (res) => setState({ status: 'ready', runs: res.items }),
      (error: unknown) => {
        if (!isAbort(error)) setState({ status: 'error', error });
      },
    );
    return () => ctrl.abort();
  }, [attempt]);

  const retry = useCallback(() => {
    setState({ status: 'loading' });
    setAttempt((n) => n + 1);
  }, []);

  function onSubset(value: Subset) {
    setSubset(value);
    setSelected([]);
    syncUrl(value, metric);
  }

  function onMetric(value: string) {
    setMetric(value);
    // The charts show both-hit only: other metrics leave their cutoff as it is.
    const k = chartK(value);
    if (k !== null) setCutoff(k);
    syncUrl(subset, value);
  }

  function toggle(id: string) {
    setSelected((cur) =>
      cur.includes(id) ? cur.filter((x) => x !== id) : cur.length < 2 ? [...cur, id] : cur,
    );
  }

  const all = state.status === 'ready' ? state.runs : [];
  const runs = sortRuns(
    all.filter((r) => r.subset === subset),
    metric,
  );
  // ci is the test fixture: not offered, but a link to it still works.
  const subsets = SUBSETS.filter((s) => s !== 'ci' || s === subset);
  const isEmpty = (s: Subset) => state.status === 'ready' && !all.some((r) => r.subset === s);
  const byId = new Map(runs.map((r) => [r.id, r]));
  const best = Object.fromEntries(
    GROUPS.map((g) => [
      g,
      Math.max(...runs.map((r) => groupValue(r.metrics, g, metric) ?? -Infinity)),
    ]),
  ) as Record<Group, number>;
  const wins = meaningWins(methodRuns(runs));
  const showLatency = runs.some((r) => typeof r.metrics.latency_ms?.p50 === 'number');
  const [a, b] = selected.map((id) => byId.get(id)).filter((r): r is RunSummary => !!r);

  return (
    <>
      <PageHead title={wins ? 'Search by meaning wins' : 'Compare the search methods'}>
        <p>
          {wins
            ? 'Over all questions it finds both needed passages more often than keyword or ' +
              'combined search at every cutoff.'
            : 'Every method answers the same HotpotQA questions, and every run is stored.'}
        </p>
        <div className="filters">
          <label className="filter">
            Subset
            <select
              value={subset}
              onChange={(e) => onSubset(e.target.value as Subset)}
              data-testid="subset"
            >
              {subsets.map((s) => (
                <option key={s} value={s} disabled={isEmpty(s) && s !== subset}>
                  {SUBSET_LABEL[s] ?? s}
                  {isEmpty(s) && ': not evaluated yet'}
                </option>
              ))}
            </select>
          </label>
          <div className="filter">
            Questions
            <div className="pills" role="group" aria-label="Question type in the charts">
              {GROUPS.map((g) => (
                <button
                  key={g}
                  type="button"
                  aria-pressed={g === group}
                  onClick={() => setGroup(g)}
                >
                  {g === 'overall' ? 'All' : GROUP_LABEL[g]}
                </button>
              ))}
            </div>
          </div>
          <div className="filter">
            Results read
            <div className="pills" role="group" aria-label="Results read">
              {CHART_KS.map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-pressed={c === cutoff}
                  onClick={() => onMetric(bothHit(c))}
                >
                  Top {c}
                </button>
              ))}
            </div>
          </div>
        </div>
      </PageHead>
      <div className="eval">
        {state.status === 'loading' && (
          <p role="status" className="loading" data-testid="runs-loading">
            Loading runs...
          </p>
        )}
        {state.status === 'error' && <ErrorNotice error={state.error} onRetry={retry} />}
        {state.status === 'ready' && runs.length === 0 && (
          <p className="empty" data-testid="runs-empty">
            No complete retrieval runs for the {subset} subset yet. Runs are produced offline with{' '}
            <code>ml eval retrieval</code> (see the README).
          </p>
        )}

        {runs.length > 0 && (
          <>
            <div className="charts">
              <EvalCharts runs={runs} group={group} k={cutoff} />
            </div>
            <h2 id="runs-h">Every stored run</h2>
            <p className="hint">
              Each run keeps its config hash, corpus hash and code version. Pick two runs to compare
              them by question type, or open a run to see the questions it missed.
            </p>
            <div className="controls" role="group" aria-label="Table options">
              <label>
                Metric
                <select
                  value={metric}
                  onChange={(e) => onMetric(e.target.value)}
                  data-testid="metric"
                >
                  {HEADLINE_METRICS.map((m) => (
                    <option key={m} value={m}>
                      {metricLabel(m)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="table-wrap" role="region" aria-labelledby="runs-caption" tabIndex={0}>
              <table className="runs" data-testid="runs-table">
                <caption id="runs-caption">
                  Latest complete run per config on <strong>{subset}</strong>, sorted by overall{' '}
                  {metricLabel(metric)}. Higher is better.
                </caption>
                <thead>
                  <tr>
                    <th scope="col" className="select-col">
                      <span className="sr-only">Select for comparison</span>
                    </th>
                    <th scope="col">Config</th>
                    {GROUPS.map((g) => {
                      const n = sharedN(runs, g);
                      return (
                        <th scope="col" key={g} className="num">
                          {GROUP_LABEL[g]}
                          {n !== null && <span className="sub">n = {n}</span>}
                        </th>
                      );
                    })}
                    {showLatency && (
                      <th scope="col" className="num">
                        p50 latency
                      </th>
                    )}
                    <th scope="col">Run</th>
                    <th scope="col">
                      <span className="sr-only">Details</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {runs.map((r) => {
                    const { name, detail } = runLabel(r);
                    const isSel = selected.includes(r.id);
                    const host = hostLabel(r.host);
                    return (
                      <tr
                        key={r.id}
                        data-testid="run-row"
                        className={isSel ? 'selected' : undefined}
                      >
                        <td className="select-col">
                          <input
                            type="checkbox"
                            checked={isSel}
                            disabled={!isSel && selected.length >= 2}
                            onChange={() => toggle(r.id)}
                            aria-label={`Select ${name} (${detail}) for comparison`}
                          />
                        </td>
                        <th scope="row">
                          <RunName run={r} />
                          {typeof r.config.description === 'string' && (
                            <span className="desc">{r.config.description}</span>
                          )}
                        </th>
                        {GROUPS.map((g) => {
                          const v = groupValue(r.metrics, g, metric);
                          return (
                            <MetricCell
                              key={g}
                              value={v}
                              best={typeof v === 'number' && v === best[g] && runs.length > 1}
                            />
                          );
                        })}
                        {showLatency && (
                          <td className="num">
                            {typeof r.metrics.latency_ms?.p50 === 'number'
                              ? fmtMs(r.metrics.latency_ms.p50)
                              : '-'}
                          </td>
                        )}
                        <td className="run-meta">
                          <time dateTime={r.createdAt}>{fmtDate(r.createdAt)}</time>
                          <span className="sub">
                            <code>{shortVersion(r.codeVersion)}</code>
                            {host && <> on {host}</>}
                          </span>
                        </td>
                        <td>
                          <Link
                            href={`/eval/runs/${r.id}`}
                            aria-label={`Failures of ${name} (${detail})`}
                          >
                            Failures
                          </Link>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div
              className={selected.length > 0 ? 'compare-bar picking' : 'compare-bar'}
              aria-live="polite"
              data-testid="compare-bar"
            >
              {selected.length < 2 ? (
                <span>
                  Select two runs to compare ({selected.length} of 2 selected). The first one
                  selected is A, the second B.
                </span>
              ) : (
                <>
                  <span>
                    A: <code>{a ? runLabel(a).name : ''}</code>, B:{' '}
                    <code>{b ? runLabel(b).name : ''}</code>
                  </span>
                  <Link
                    className="button primary"
                    href={`/eval/compare?ids=${selected[0]},${selected[1]}`}
                    data-testid="compare-link"
                  >
                    Compare A and B
                  </Link>
                </>
              )}
            </div>

            {runs.some((r) => !r.liveAvailable) && <p className="hint">{OFFLINE_NOTE}</p>}
            {showLatency && (
              <p className="hint">
                Latency: median per question during the offline run, on the host that ran it, not
                the production server. Dense and hybrid runs reuse stored question vectors; a live
                search also has to compute one. Keyword search is Postgres full-text ranking, not
                BM25.
              </p>
            )}
          </>
        )}

        <details className="glossary">
          <summary>What the metrics mean</summary>
          <dl>
            {Object.entries(METRIC_HELP).map(([family, help]) => (
              <div key={family}>
                <dt>
                  {metricLabel(
                    family === 'ndcg' ? 'ndcg@10' : family === 'mrr' ? 'mrr' : `${family}@k`,
                  )}
                </dt>
                <dd>{help}</dd>
              </div>
            ))}
            <div>
              <dt>Bridge / comparison</dt>
              <dd>
                HotpotQA question types. Bridge questions need a fact from one paragraph to find the
                other; comparison questions name both entities.
              </dd>
            </div>
          </dl>
        </details>
      </div>
    </>
  );
}
