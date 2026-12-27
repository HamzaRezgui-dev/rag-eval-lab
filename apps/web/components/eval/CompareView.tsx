'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api, isAbort } from '@/lib/api';
import {
  GROUPS,
  GROUP_LABEL,
  compareMetricNames,
  fmtDate,
  fmtDelta,
  fmtMetric,
  metricLabel,
  shortVersion,
} from '@/lib/metrics';
import type { CompareRow, RunComparison, RunDetail } from '@/lib/types';
import { ErrorNotice } from '../ErrorNotice';
import { PageHead } from '../PageHead';
import { OFFLINE_NOTE, RunName, hostLabel } from './RunBadges';

type State =
  | { status: 'loading' }
  | { status: 'error'; error: unknown }
  | { status: 'ready'; data: RunComparison };

function RunCard({ label, run }: { label: 'A' | 'B'; run: RunDetail }) {
  const host = hostLabel(run.host);
  return (
    <div className="run-card" data-testid={`run-card-${label}`}>
      <p className="run-card-label">Run {label}</p>
      <RunName run={run} />
      <dl className="facts">
        <div>
          <dt>Subset</dt>
          <dd>{run.subset}</dd>
        </div>
        <div>
          <dt>Questions</dt>
          <dd>{run.nQuestions}</dd>
        </div>
        <div>
          <dt>Corpus</dt>
          <dd>{run.corpusSize} paragraphs</dd>
        </div>
        <div>
          <dt>Code</dt>
          <dd>
            <code title={run.codeVersion}>{shortVersion(run.codeVersion)}</code>
          </dd>
        </div>
        <div>
          <dt>Date</dt>
          <dd>
            <time dateTime={run.createdAt}>{fmtDate(run.createdAt)}</time>
            {host && <> on {host}</>}
          </dd>
        </div>
      </dl>
      <Link href={`/eval/runs/${run.id}`}>Failures of run {label}</Link>
    </div>
  );
}

function DeltaCell({ v }: { v: number | null }) {
  const cls =
    v === null || Math.abs(v) < 0.0005 ? 'num delta' : v > 0 ? 'num delta pos' : 'num delta neg';
  return <td className={cls}>{fmtDelta(v)}</td>;
}

function GroupTable({ group, rows }: { group: (typeof GROUPS)[number]; rows: CompareRow[] }) {
  const n = rows.find((r) => r.metric === 'n');
  const metrics = rows
    .filter((r) => r.metric !== 'n')
    .sort((x, y) => compareMetricNames(x.metric, y.metric));
  const id = `cmp-${group}`;
  return (
    <div className="table-wrap" role="region" aria-labelledby={id} tabIndex={0}>
      <table className="compare" data-testid={`compare-${group}`}>
        <caption id={id}>
          {GROUP_LABEL[group]}
          {n && (
            <span className="sub">
              {' '}
              n = {n.a ?? '-'} (A), {n.b ?? '-'} (B)
            </span>
          )}
        </caption>
        <thead>
          <tr>
            <th scope="col">Metric</th>
            <th scope="col" className="num">
              A
            </th>
            <th scope="col" className="num">
              B
            </th>
            <th scope="col" className="num">
              <abbr title="B minus A">Δ</abbr>
              <span className="sr-only"> B minus A</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {metrics.map((r) => (
            <tr key={r.metric}>
              <th scope="row">{metricLabel(r.metric)}</th>
              <td className="num">{fmtMetric(r.a)}</td>
              <td className="num">{fmtMetric(r.b)}</td>
              <DeltaCell v={r.delta} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function CompareView({ ids }: { ids: [string, string] }) {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [a, b] = ids;

  useEffect(() => {
    const ctrl = new AbortController();
    api.compare(a, b, ctrl.signal).then(
      (data) => setState({ status: 'ready', data }),
      (error: unknown) => {
        if (!isAbort(error)) setState({ status: 'error', error });
      },
    );
    return () => ctrl.abort();
  }, [a, b, attempt]);

  const retry = useCallback(() => {
    setState({ status: 'loading' });
    setAttempt((n) => n + 1);
  }, []);

  return (
    <>
      <PageHead
        title="Compare two runs"
        crumbs={
          <>
            <Link href="/eval">Eval lab</Link> / Compare
          </>
        }
      />
      <div className="eval">
        {state.status === 'loading' && (
          <p role="status" className="loading">
            Loading comparison...
          </p>
        )}
        {state.status === 'error' && <ErrorNotice error={state.error} onRetry={retry} />}
        {state.status === 'ready' && (
          <>
            <div className="run-cards">
              <RunCard label="A" run={state.data.a} />
              <RunCard label="B" run={state.data.b} />
            </div>
            <p>
              <Link href={`/eval/compare?ids=${b},${a}`} data-testid="swap">
                Swap A and B
              </Link>
            </p>
            {!state.data.sameCorpus && (
              <p className="warning" role="note" data-testid="corpus-warning">
                <strong>Not comparable:</strong> these runs searched different corpora (different
                corpus hashes), so their metrics measure different tasks.
              </p>
            )}
            {(!state.data.a.liveAvailable || !state.data.b.liveAvailable) && (
              <p className="hint">{OFFLINE_NOTE}</p>
            )}
            {state.data.rows.length === 0 ? (
              <p className="empty" data-testid="compare-empty">
                These runs share no metric to compare.
              </p>
            ) : (
              <>
                <p className="hint">
                  Δ is B minus A, computed by the API. Every metric here is higher-is-better, so a
                  positive Δ means B ranks the gold paragraphs better.
                </p>
                <div className="compare-grid">
                  {GROUPS.map((g) => {
                    const rows = state.data.rows.filter((r) => r.group === g);
                    return rows.length > 0 && <GroupTable key={g} group={g} rows={rows} />;
                  })}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </>
  );
}
