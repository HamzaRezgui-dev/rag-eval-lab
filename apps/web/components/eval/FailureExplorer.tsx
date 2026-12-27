'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api, isAbort, type Missed } from '@/lib/api';
import {
  GROUPS,
  GROUP_LABEL,
  fmtDate,
  fmtMetric,
  groupValue,
  liveSearchConfig,
  metricLabel,
  scoreKind,
} from '@/lib/metrics';
import {
  CUTOFF_KS,
  DEFAULT_CONFIG,
  DEFAULT_SUBSET,
  RUNS_ONLY_SUBSET,
  searchPageQuery,
  resultsPageQuery,
  type ResultsFilters,
} from '@/lib/params';
import { wikipediaUrl } from '@/lib/text';
import type { QuestionType, RunDetail, RunResultItem, RunResultsPage } from '@/lib/types';
import { ErrorNotice } from '../ErrorNotice';
import { PageHead } from '../PageHead';
import { OFFLINE_NOTE, RunName, hostLabel } from './RunBadges';

const PAGE_SIZE = 10;
/** The api serves pages 1 to 500. */
const MAX_PAGE = 500;
const RUN_METRICS = ['both_hit@10', 'recall@10', 'hit@10', 'mrr', 'ndcg@10'];

type Load<T> =
  { status: 'loading' } | { status: 'error'; error: unknown } | { status: 'ready'; data: T };

function goldRankText(rank: number | null, k: number, depth: number | null): string {
  if (rank === null) return depth ? `not in the top ${depth}` : 'not retrieved';
  if (rank <= k) return `rank ${rank}`;
  return `rank ${rank}, outside the top ${k}`;
}

function QuestionCard({
  item,
  k,
  depth,
  searchHref,
  scoreLabel,
}: {
  item: RunResultItem;
  k: number;
  depth: number | null;
  /** null: Search does not serve this run's corpus. */
  searchHref: string | null;
  scoreLabel: string;
}) {
  const headingId = `q-${item.questionId}`;
  const ranked = item.ranked.filter((r) => r.rank <= k);
  return (
    <li className="qcard" data-testid="question-card">
      <article aria-labelledby={headingId}>
        <p className="qcard-head">
          <span className="badge">{item.type}</span>
          <span className={item.nFound === item.gold.length ? 'found all' : 'found'}>
            {item.nFound} of {item.gold.length} gold in the top {k}
          </span>
          <code className="qid">{item.questionId}</code>
        </p>
        <h3 id={headingId}>{item.question}</h3>
        <p className="answer">
          Gold answer: <strong>{item.answer}</strong>
        </p>
        <div className="qcard-cols">
          <div>
            <h4>Gold paragraphs</h4>
            <ul className="gold-list" data-testid="gold-list">
              {item.gold.map((g) => (
                <li key={g.chunkId} className={g.rank !== null && g.rank <= k ? 'hit' : 'miss'}>
                  <span className="title">{g.title ?? `paragraph ${g.chunkId}`}</span>{' '}
                  <span className="rank-note" data-testid="gold-rank">
                    {goldRankText(g.rank, k, depth)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <div
              className="table-wrap"
              role="region"
              aria-labelledby={`${headingId}-ranked`}
              tabIndex={0}
            >
              <table className="ranked">
                <caption id={`${headingId}-ranked`}>Retrieved, top {k}</caption>
                <thead>
                  <tr>
                    <th scope="col" className="num">
                      Rank
                    </th>
                    <th scope="col">Paragraph</th>
                    <th scope="col" className="num">
                      {scoreLabel}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {ranked.map((r) => (
                    <tr key={r.rank} className={r.isGold ? 'gold' : undefined} data-gold={r.isGold}>
                      <td className="num">{r.rank}</td>
                      <th scope="row">
                        {r.title !== null ? (
                          <a href={wikipediaUrl(r.title)} target="_blank" rel="noopener noreferrer">
                            {r.title}
                          </a>
                        ) : (
                          `paragraph ${r.chunkId}`
                        )}
                        {r.isGold && <span className="badge gold-badge">gold</span>}
                      </th>
                      <td className="num">{r.score.toFixed(3)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
        {searchHref !== null && (
          <p>
            <Link href={searchHref} data-testid="open-in-search">
              Open this question in the search page
            </Link>
          </p>
        )}
      </article>
    </li>
  );
}

export function FailureExplorer({ runId, initial }: { runId: string; initial: ResultsFilters }) {
  const [filters, setFilters] = useState<ResultsFilters>(initial);
  const [run, setRun] = useState<Load<RunDetail>>({ status: 'loading' });
  const [results, setResults] = useState<Load<RunResultsPage>>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const ctrl = new AbortController();
    api.run(runId, ctrl.signal).then(
      (data) => setRun({ status: 'ready', data }),
      (error: unknown) => {
        if (!isAbort(error)) setRun({ status: 'error', error });
      },
    );
    return () => ctrl.abort();
  }, [runId, attempt]);

  useEffect(() => {
    const ctrl = new AbortController();
    api
      .results(
        runId,
        {
          ...(filters.type ? { type: filters.type } : {}),
          ...(filters.missed ? { missed: filters.missed } : {}),
          k: filters.k,
          page: filters.page,
          pageSize: PAGE_SIZE,
        },
        ctrl.signal,
      )
      .then(
        (data) => setResults({ status: 'ready', data }),
        (error: unknown) => {
          if (!isAbort(error)) setResults({ status: 'error', error });
        },
      );
    return () => ctrl.abort();
  }, [runId, filters, attempt]);

  const retry = useCallback(() => {
    setRun((r) => (r.status === 'error' ? { status: 'loading' } : r));
    setResults({ status: 'loading' });
    setAttempt((n) => n + 1);
  }, []);

  function update(patch: Partial<ResultsFilters>) {
    const next = { ...filters, page: 1, ...patch };
    setFilters(next);
    setResults({ status: 'loading' });
    const url = new URL(window.location.href);
    url.search = resultsPageQuery(next);
    window.history.replaceState(null, '', url);
  }

  const runData = run.status === 'ready' ? run.data : null;
  const depth = typeof runData?.metrics.depth === 'number' ? runData.metrics.depth : null;
  const live = runData ? liveSearchConfig(runData) : null;
  const scoreLabel = runData ? scoreKind(runData.config) : 'Score';
  // Any k in 1..20 is carried over, so the search page shows the same gold status. No link for a
  // corpus Search does not serve: the question can be missing there, or be easier to answer.
  const inSearch = runData !== null && runData.subset !== RUNS_ONLY_SUBSET;
  const searchHref = (qid: string) =>
    inSearch ? `/search?${searchPageQuery(qid, live ?? DEFAULT_CONFIG, filters.k)}` : null;
  const totalPages =
    results.status === 'ready'
      ? Math.max(1, Math.ceil(results.data.total / results.data.pageSize))
      : 1;

  return (
    <>
      <PageHead
        title="Failure explorer"
        crumbs={
          <>
            <Link href="/eval">Eval lab</Link> / Failure explorer
          </>
        }
      />
      <div className="eval">
        {run.status === 'loading' && (
          <p role="status" className="loading">
            Loading run...
          </p>
        )}
        {run.status === 'error' && (
          <ErrorNotice error={run.error} onRetry={retry} testId="run-error" />
        )}
        {runData && (
          <section aria-label="Run" className="run-head" data-testid="run-head">
            <RunName run={runData} />
            {typeof runData.config.description === 'string' && (
              <p className="desc">{runData.config.description}</p>
            )}
            <p className="sub">
              {runData.subset}, {runData.nQuestions} questions, {runData.corpusSize} paragraphs,{' '}
              <code>{runData.codeVersion}</code>,{' '}
              <time dateTime={runData.createdAt}>{fmtDate(runData.createdAt)}</time>
              {hostLabel(runData.host) && <> on {hostLabel(runData.host)}</>}
            </p>
            {!runData.liveAvailable && <p className="hint">{OFFLINE_NOTE}</p>}
            {!inSearch && (
              <p className="hint" data-testid="runs-only-note">
                The Search page uses the {DEFAULT_SUBSET} paragraphs, so these questions cannot be
                opened there.
              </p>
            )}
            <div
              className="table-wrap"
              role="region"
              aria-labelledby="run-metrics-caption"
              tabIndex={0}
            >
              <table className="metrics-by-type" data-testid="run-metrics">
                <caption id="run-metrics-caption">Metrics by question type</caption>
                <thead>
                  <tr>
                    <th scope="col">Metric</th>
                    {GROUPS.map((g) => (
                      <th scope="col" key={g} className="num">
                        {GROUP_LABEL[g]}
                        {typeof groupValue(runData.metrics, g, 'n') === 'number' && (
                          <span className="sub">n = {groupValue(runData.metrics, g, 'n')}</span>
                        )}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {RUN_METRICS.map((m) => (
                    <tr key={m}>
                      <th scope="row">{metricLabel(m)}</th>
                      {GROUPS.map((g) => (
                        <td key={g} className="num">
                          {fmtMetric(groupValue(runData.metrics, g, m))}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        <section aria-labelledby="questions-heading">
          <h2 id="questions-heading" className="h3">
            Questions
          </h2>
          <form
            className="controls"
            aria-label="Filter questions"
            onSubmit={(e) => e.preventDefault()}
          >
            <label>
              Type
              <select
                value={filters.type}
                onChange={(e) => update({ type: e.target.value as QuestionType | '' })}
                data-testid="filter-type"
              >
                <option value="">bridge and comparison</option>
                <option value="bridge">bridge</option>
                <option value="comparison">comparison</option>
              </select>
            </label>
            <label>
              Show
              <select
                value={filters.missed}
                onChange={(e) => update({ missed: e.target.value as Missed | '' })}
                data-testid="filter-missed"
              >
                <option value="one">missed one gold paragraph</option>
                <option value="both">missed both gold paragraphs</option>
                <option value="">all questions</option>
              </select>
            </label>
            <label>
              Cutoff k
              <select
                value={filters.k}
                onChange={(e) => update({ k: Number(e.target.value) })}
                data-testid="filter-k"
              >
                {(CUTOFF_KS.includes(filters.k)
                  ? CUTOFF_KS
                  : [...CUTOFF_KS, filters.k].sort((x, y) => x - y)
                ).map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </label>
          </form>

          {results.status === 'loading' && (
            <p role="status" className="loading">
              Loading questions...
            </p>
          )}
          {results.status === 'error' && <ErrorNotice error={results.error} onRetry={retry} />}
          {results.status === 'ready' && (
            <>
              <div
                className="table-wrap"
                role="region"
                aria-labelledby="summary-caption"
                tabIndex={0}
              >
                <table className="summary" data-testid="missed-summary">
                  <caption id="summary-caption">
                    Gold paragraphs found in the top {results.data.k}, by question type (all
                    questions of the run)
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Type</th>
                      <th scope="col" className="num">
                        Questions
                      </th>
                      <th scope="col" className="num">
                        Found both
                      </th>
                      <th scope="col" className="num">
                        Missed one
                      </th>
                      <th scope="col" className="num">
                        Missed both
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {results.data.summary.map((s) => (
                      <tr key={s.type}>
                        <th scope="row">{s.type}</th>
                        <td className="num">{s.n}</td>
                        <td className="num">{s.foundAll}</td>
                        <td className="num">{s.missedOne}</td>
                        <td className="num">{s.missedBoth}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <p role="status" className="meta" data-testid="results-count">
                {results.data.total} matching questions
                {results.data.total > 0 && (
                  <>
                    , page {results.data.page} of {totalPages}
                  </>
                )}
                .
              </p>

              {results.data.items.length === 0 ? (
                <p className="empty" data-testid="results-empty">
                  No question matches these filters at k = {results.data.k}.
                </p>
              ) : (
                <ol className="qlist">
                  {results.data.items.map((item) => (
                    <QuestionCard
                      key={item.questionId}
                      item={item}
                      k={results.data.k}
                      depth={depth}
                      searchHref={searchHref(item.questionId)}
                      scoreLabel={scoreLabel}
                    />
                  ))}
                </ol>
              )}

              {totalPages > 1 && (
                <nav className="pager" aria-label="Pages">
                  <button
                    type="button"
                    disabled={filters.page <= 1}
                    onClick={() => update({ page: filters.page - 1 })}
                    data-testid="prev-page"
                  >
                    Previous
                  </button>
                  <span>
                    Page {results.data.page} of {totalPages}
                    {totalPages > MAX_PAGE && ` (the list stops at page ${MAX_PAGE})`}
                  </span>
                  <button
                    type="button"
                    disabled={filters.page >= Math.min(totalPages, MAX_PAGE)}
                    onClick={() => update({ page: filters.page + 1 })}
                    data-testid="next-page"
                  >
                    Next
                  </button>
                </nav>
              )}

              <p className="license" data-testid="results-license">
                {results.data.license.attribution} ({results.data.license.spdx})
              </p>
            </>
          )}
        </section>
      </div>
    </>
  );
}
