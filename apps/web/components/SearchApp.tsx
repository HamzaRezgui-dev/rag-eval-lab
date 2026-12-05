'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { errorMessage } from '@/lib/text';
import type { ApiErrorBody, QuestionDetail, QuestionItem, SearchResponse } from '@/lib/types';
import { Passage } from './Passage';

type TypeFilter = '' | 'bridge' | 'comparison';

const QUESTION_ID = /^[0-9a-f]{24}$/;

/** Shareable links carry a HotpotQA question id only, never free text (PRIV-2). */
function setQidInUrl(id: string | null) {
  const url = new URL(window.location.href);
  url.search = id ? `?qid=${id}` : '';
  window.history.replaceState(null, '', url);
}

const CONFIGS = [
  { value: 'fts', label: 'Postgres FTS (lexical)', live: true },
  { value: 'dense', label: 'Dense (bge-small), coming in M2', live: false },
  { value: 'hybrid', label: 'Hybrid (RRF), coming in M3', live: false },
];

async function readError(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as Partial<ApiErrorBody>;
  return errorMessage(res.status, body.code ?? '', res.headers.get('retry-after'));
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(await readError(res));
  return (await res.json()) as T;
}

export function SearchApp() {
  const [question, setQuestion] = useState('');
  const [config, setConfig] = useState('fts');
  const [k, setK] = useState(10);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('');
  const [picked, setPicked] = useState<QuestionDetail | null>(null);
  const [showAnswer, setShowAnswer] = useState(false);
  const [response, setResponse] = useState<SearchResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function runSearch(text: string, questionId?: string) {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ question: text, config, k, ...(questionId ? { questionId } : {}) }),
      });
      if (!res.ok) {
        setResponse(null);
        setError(await readError(res));
        return;
      }
      setResponse((await res.json()) as SearchResponse);
    } catch {
      setError('Network error. Retry shortly.');
    } finally {
      setLoading(false);
    }
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    await runSearch(question, picked?.text === question ? picked.id : undefined);
  }

  async function loadQuestion(id: string) {
    await applyQuestion(await getJson<QuestionDetail>(`/api/questions/${id}`));
  }

  async function applyQuestion(detail: QuestionDetail) {
    setPicked(detail);
    setQuestion(detail.text);
    setQidInUrl(detail.id);
    await runSearch(detail.text, detail.id);
  }

  async function onRandom() {
    setError(null);
    setShowAnswer(false);
    try {
      const qs = new URLSearchParams({ random: 'true' });
      if (typeFilter) qs.set('type', typeFilter);
      const page = await getJson<{ items: QuestionItem[] }>(`/api/questions?${qs.toString()}`);
      const item = page.items[0];
      if (!item) {
        setError('No questions loaded yet. Run the ingest command first.');
        return;
      }
      await loadQuestion(item.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Request failed.');
    }
  }

  function onQuestionChange(value: string) {
    setQuestion(value);
    if (picked && value !== picked.text) setQidInUrl(null);
  }

  // Deep link: /?qid=<HotpotQA id> loads that question on first render.
  useEffect(() => {
    const qid = new URLSearchParams(window.location.search).get('qid');
    if (!qid || !QUESTION_ID.test(qid)) return;
    let cancelled = false;
    getJson<QuestionDetail>(`/api/questions/${qid}`).then(
      (detail) => {
        if (!cancelled) void applyQuestion(detail);
      },
      (err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Request failed.');
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once on mount
  }, []);

  const goldIds = new Set(
    picked && picked.text === question ? picked.gold.map((g) => g.chunkId) : [],
  );
  const found = new Set(response?.results.filter((r) => r.gold?.isGold).map((r) => r.chunkId));
  const missing =
    picked && picked.text === question ? picked.gold.filter((g) => !found.has(g.chunkId)) : [];

  return (
    <div className="app">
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
          placeholder="Ask a multi-hop question, or pick a random HotpotQA question"
          onChange={(e) => onQuestionChange(e.target.value)}
        />
        <div className="controls">
          <label>
            Retrieval
            <select value={config} onChange={(e) => setConfig(e.target.value)} data-testid="config">
              {CONFIGS.map((c) => (
                <option key={c.value} value={c.value} disabled={!c.live}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            k
            <select value={k} onChange={(e) => setK(Number(e.target.value))} data-testid="k">
              {[5, 10, 20].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <button
            type="submit"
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
      </form>

      {error && (
        <p className="error" role="alert" data-testid="error">
          {error}
        </p>
      )}

      {picked && picked.text === question && (
        <section className="picked" data-testid="picked">
          <span className="badge">{picked.type}</span> HotpotQA question <code>{picked.id}</code>.
          Gold paragraphs:{' '}
          {picked.gold.map((g, i) => (
            <span key={g.chunkId}>
              {i > 0 && ', '}
              <strong>{g.title}</strong>
            </span>
          ))}
          .{' '}
          <button type="button" className="link" onClick={() => setShowAnswer((v) => !v)}>
            {showAnswer ? 'Hide' : 'Show'} gold answer
          </button>
          {showAnswer && <span data-testid="gold-answer"> {picked.answer}</span>}
        </section>
      )}

      {response && (
        <section aria-label="Results">
          <p className="meta" data-testid="meta">
            {response.results.length} paragraphs, config <code>{response.config}</code>, FTS{' '}
            {response.timingsMs.fts ?? '-'} ms, total {response.timingsMs.total ?? '-'} ms
            {goldIds.size > 0 && (
              <>
                {' '}
                - gold found: {found.size}/{goldIds.size}
              </>
            )}
          </p>
          {missing.length > 0 && (
            <p className="missing" data-testid="missing-gold">
              Not in the top {response.k}: {missing.map((g) => g.title).join(', ')}
            </p>
          )}
          {response.results.length === 0 ? (
            <p data-testid="no-results">No paragraph matches these words.</p>
          ) : (
            <ol className="results">
              {response.results.map((r) => (
                <Passage key={r.chunkId} result={r} />
              ))}
            </ol>
          )}
        </section>
      )}
    </div>
  );
}
