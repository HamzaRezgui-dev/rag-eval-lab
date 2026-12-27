'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, isAbort } from '@/lib/api';
import { scoreKind } from '@/lib/metrics';
import { DEFAULT_CONFIG, DEFAULT_K, QUESTION_ID, SEARCH_KS, searchPageQuery } from '@/lib/params';
import type { LiveConfig, QuestionDetail, SearchResponse } from '@/lib/types';
import { ErrorNotice } from './ErrorNotice';
import { PageHead } from './PageHead';
import { Passage } from './Passage';
import { Timings } from './Timings';

type TypeFilter = '' | 'bridge' | 'comparison';

/** Shareable links: question id, config and k only, never free text (PRIV-2). */
function syncUrl(id: string | null, config: LiveConfig, k: number) {
  const url = new URL(window.location.href);
  url.search = searchPageQuery(id, config, k);
  window.history.replaceState(null, '', url);
}

// Live configs first (dense is the default: it beats hybrid on the stored dev2000 runs,
// ADR-009 amendment). Offline-only configs are listed but disabled (ADR-027).
const CONFIGS: { value: string; label: string; live: boolean }[] = [
  { value: 'dense', label: 'Dense (bge-small)', live: true },
  { value: 'hybrid', label: 'Hybrid (RRF of FTS + dense)', live: true },
  { value: 'fts', label: 'Postgres FTS (lexical)', live: true },
  { value: 'hybrid_rerank', label: 'Hybrid + reranker: evaluated offline only', live: false },
  { value: 'dense:granite', label: 'Dense (granite): evaluated offline only', live: false },
];

/** HotpotQA questions need two passages; other counts are said in numbers. */
function foundTitle(n: number, of: number): string {
  if (of !== 2) return `Found ${n} of ${of}`;
  return ['Found neither', 'Found one of two', 'Found both'][n];
}

interface Props {
  initialConfig?: LiveConfig;
  initialK?: number;
}

export function SearchApp({ initialConfig = DEFAULT_CONFIG, initialK = DEFAULT_K }: Props) {
  const [question, setQuestion] = useState('');
  const [config, setConfig] = useState<LiveConfig>(initialConfig);
  const [k, setK] = useState(initialK);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('');
  const [picked, setPicked] = useState<QuestionDetail | null>(null);
  const [showAnswer, setShowAnswer] = useState(false);
  const [response, setResponse] = useState<SearchResponse | null>(null);
  // The dataset question `response` answers. The verdict must never judge another one.
  const [answeredId, setAnsweredId] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const inflight = useRef<AbortController | null>(null);
  const last = useRef<{ text: string; questionId?: string } | null>(null);

  async function runSearch(text: string, questionId?: string, cfg = config, kk = k) {
    inflight.current?.abort();
    const ctrl = new AbortController();
    inflight.current = ctrl;
    last.current = { text, questionId };
    setLoading(true);
    setError(null);
    try {
      const res = await api.search(
        { question: text, config: cfg, k: kk, ...(questionId ? { questionId } : {}) },
        ctrl.signal,
      );
      setResponse(res);
      setAnsweredId(questionId ?? null);
    } catch (err) {
      if (isAbort(err)) return;
      setResponse(null);
      setError(err);
    } finally {
      if (inflight.current === ctrl) setLoading(false);
    }
  }

  const pickedMatches = picked !== null && picked.text === question;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    await runSearch(question, pickedMatches ? picked.id : undefined);
  }

  async function applyQuestion(detail: QuestionDetail, cfg = config) {
    setPicked(detail);
    setQuestion(detail.text);
    syncUrl(detail.id, cfg, k);
    await runSearch(detail.text, detail.id, cfg);
  }

  async function onRandom() {
    setError(null);
    setShowAnswer(false);
    try {
      const page = await api.questions({
        random: true,
        ...(typeFilter ? { type: typeFilter } : {}),
      });
      const item = page.items[0];
      if (!item) {
        setError('No questions loaded yet. Run the ingest command first.');
        return;
      }
      await applyQuestion(await api.question(item.id));
    } catch (err) {
      setError(err);
    }
  }

  function onQuestionChange(value: string) {
    setQuestion(value);
    if (picked && value !== picked.text) syncUrl(null, config, k);
  }

  function onConfigChange(value: LiveConfig) {
    setConfig(value);
    syncUrl(pickedMatches ? picked.id : null, value, k);
    // Re-run the current search so configs can be compared on the same question.
    if (response && last.current) void runSearch(last.current.text, last.current.questionId, value);
  }

  function onKChange(value: number) {
    setK(value);
    syncUrl(pickedMatches ? picked.id : null, config, value);
    if (response && last.current) {
      void runSearch(last.current.text, last.current.questionId, config, value);
    }
  }

  function onRetry() {
    if (last.current) void runSearch(last.current.text, last.current.questionId);
  }

  // Deep link: /search?qid=<HotpotQA id>[&config=...] loads that question on first render.
  useEffect(() => {
    const qid = new URLSearchParams(window.location.search).get('qid');
    if (!qid || !QUESTION_ID.test(qid)) return;
    let cancelled = false;
    api.question(qid).then(
      (detail) => {
        if (!cancelled) void applyQuestion(detail);
      },
      (err: unknown) => {
        if (!cancelled) setError(err);
      },
    );
    return () => {
      cancelled = true;
      inflight.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once on mount
  }, []);

  const gold = pickedMatches ? picked.gold : [];
  const rankOf = new Map(
    response?.results.filter((r) => r.gold?.isGold).map((r) => [r.chunkId, r.rank]),
  );
  const judged = response !== null && pickedMatches && answeredId === picked.id;
  const missing = judged ? gold.filter((g) => !rankOf.has(g.chunkId)) : [];
  const nFound = gold.length - missing.length;
  const scoreLabel = response ? scoreKind(response.config) : '';

  return (
    <>
      <PageHead title="Search the passages">
        <p>
          Pick a question or type your own, then see what each method finds. Dataset questions come
          with the passages they need, so you can check the result.
        </p>
        <form className="search" onSubmit={onSubmit} aria-label="Search">
          <label htmlFor="question" className="sr-only">
            Question
          </label>
          <textarea
            id="question"
            data-testid="question-input"
            value={question}
            maxLength={300}
            rows={2}
            placeholder="Type a question, or pick a random one"
            onChange={(e) => onQuestionChange(e.target.value)}
          />
          <div className="controls">
            <label>
              Retrieval
              <select
                value={config}
                onChange={(e) => onConfigChange(e.target.value as LiveConfig)}
                data-testid="config"
                aria-describedby="config-help"
              >
                {CONFIGS.map((c) => (
                  <option key={c.value} value={c.value} disabled={!c.live}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              k
              <select value={k} onChange={(e) => onKChange(Number(e.target.value))} data-testid="k">
                {(SEARCH_KS.includes(k) ? SEARCH_KS : [...SEARCH_KS, k].sort((x, y) => x - y)).map(
                  (n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ),
                )}
              </select>
            </label>
            <button
              type="submit"
              className="primary"
              disabled={loading || question.trim().length < 3}
              data-testid="search"
            >
              {loading ? 'Searching...' : 'Search'}
            </button>
            <span className="spacer" />
            <label>
              Type
              <select
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value as TypeFilter)}
                data-testid="type-filter"
              >
                <option value="">any</option>
                <option value="bridge">bridge</option>
                <option value="comparison">comparison</option>
              </select>
            </label>
            <button type="button" onClick={onRandom} disabled={loading} data-testid="random">
              Random HotpotQA question
            </button>
          </div>
          <p id="config-help" className="hint">
            Dense is the default: it ranks gold paragraphs higher than hybrid in the stored
            evaluation runs (see the Eval lab). Reranking and the granite embedder are evaluated
            offline only: too expensive for this 4-core CPU.
          </p>
        </form>
      </PageHead>
      <div className="app">
        {error !== null && <ErrorNotice error={error} onRetry={onRetry} />}
        {!response && !pickedMatches && error === null && (
          <p className="empty">The passages found will appear here.</p>
        )}
        <div className="split">
          {(pickedMatches || response) && (
            <div className="split-side">
              {pickedMatches && (
                <section className="picked" data-testid="picked" aria-label="Picked question">
                  <h2>{judged ? foundTitle(nFound, gold.length) : 'Needed passages'}</h2>
                  <ul className="needed">
                    {gold.map((g) => {
                      const rank = judged ? rankOf.get(g.chunkId) : undefined;
                      return (
                        <li key={g.chunkId} className={rank ? 'hit' : undefined}>
                          <span>{g.title}</span>
                          {judged && <span>{rank ? `#${rank}` : 'not found'}</span>}
                        </li>
                      );
                    })}
                  </ul>
                  <p>
                    <button
                      type="button"
                      className="link"
                      aria-expanded={showAnswer}
                      onClick={() => setShowAnswer((v) => !v)}
                    >
                      {showAnswer ? 'Hide' : 'Show'} gold answer
                    </button>
                    {showAnswer && <strong data-testid="gold-answer"> {picked.answer}</strong>}
                  </p>
                  <p className="hint">
                    <span className="badge">{picked.type}</span> HotpotQA question{' '}
                    <code>{picked.id}</code>
                  </p>
                </section>
              )}
              {response && (
                <div className="search-facts">
                  <p className="meta" data-testid="meta">
                    {response.results.length} paragraphs, config <code>{response.config}</code>
                    {judged && gold.length > 0 && (
                      <>
                        {' '}
                        - gold found: {nFound}/{gold.length}
                      </>
                    )}
                  </p>
                  {missing.length > 0 && (
                    <p className="missing" data-testid="missing-gold">
                      Not in the top {response.k}: {missing.map((g) => g.title).join(', ')}
                    </p>
                  )}
                  <Timings timings={response.timingsMs} />
                </div>
              )}
            </div>
          )}

          {response && (
            <section aria-labelledby="results-h" aria-busy={loading}>
              <h2 id="results-h">Results</h2>
              {response.results.length === 0 ? (
                <p data-testid="no-results">No paragraph matches these words.</p>
              ) : (
                <>
                  <p className="hint" data-testid="score-note">
                    Score: {scoreLabel}. Each config scores on its own scale; only the order is
                    comparable across configs.
                  </p>
                  <ol className="results">
                    {response.results.map((r) => (
                      <Passage key={r.chunkId} result={r} scoreLabel={scoreLabel} />
                    ))}
                  </ol>
                </>
              )}
            </section>
          )}
        </div>
      </div>
    </>
  );
}
