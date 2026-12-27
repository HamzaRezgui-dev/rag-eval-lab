'use client';

import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '@/lib/api';
import {
  ASK_KS,
  DEFAULT_ASK_K,
  askProblemText,
  hasModelAnswer,
  problemOf,
  type AskBody,
  type AskProblem,
} from '@/lib/ask';
import { scoreKind } from '@/lib/metrics';
import { DEFAULT_CONFIG, QUESTION_ID } from '@/lib/params';
import type { LiveConfig, QuestionDetail } from '@/lib/types';
import { PageHead } from '../PageHead';
import { Passage } from '../Passage';
import { fmtMs } from '../Timings';
import { AskAnswer, passageAnchor, resolveCitations } from './AskAnswer';
import { AskTimings } from './AskTimings';
import { useAsk, type AskState } from './useAsk';

// Live configs only: the offline-only ones cannot be asked (422 config_offline_only).
const CONFIGS: { value: LiveConfig; label: string }[] = [
  { value: 'dense', label: 'Dense (bge-small)' },
  { value: 'hybrid', label: 'Hybrid (RRF of FTS + dense)' },
  { value: 'fts', label: 'Postgres FTS (lexical)' },
];

/** Shareable links carry a HotpotQA question id only, never free text (PRIV-2). */
function syncUrl(id: string | null) {
  const url = new URL(window.location.href);
  url.search = id ? `qid=${id}` : '';
  window.history.replaceState(null, '', url);
}

function statusText(s: AskState): string {
  const n = s.results?.length ?? 0;
  const retrieved =
    s.results && s.retrievalTimings
      ? `${n} passage${n === 1 ? '' : 's'} retrieved in ${fmtMs(s.retrievalTimings.total)}.`
      : '';
  switch (s.phase) {
    case 'connecting':
    case 'retrieving':
      return 'Retrieving passages...';
    case 'retrieved':
      return `${retrieved} Preparing the prompt...`;
    case 'queued':
      return s.queue
        ? `${retrieved} Waiting for the generator: position ${s.queue.position}, about ${s.queue.etaS} s.`
        : retrieved;
    case 'generating':
      return `${retrieved} Generating the answer...`;
    case 'done':
      if (s.done?.outcome === 'low_relevance') return 'No confident answer for this question.';
      if (s.done?.outcome === 'no_passages') return 'No passage found for this question.';
      if (s.done?.outcome === 'stored') return 'Stored answer shown (generation budget used up).';
      return 'Answer ready.';
    case 'cancelled':
      return 'Stopped. Nothing more is generated for this ask.';
    default:
      return '';
  }
}

/** One sentence for screen readers when an ask finishes, instead of per-token updates. */
function doneAnnouncement(s: AskState): string {
  const d = s.done;
  if (s.phase !== 'done' || !hasModelAnswer(d)) return '';
  const cites = resolveCitations(d.citations, s.results, s.passagesInPrompt).filter((c) => c.valid);
  if (cites.length === 0) return 'Not supported by the shown passages.';
  const label = d.outcome === 'stored' ? 'Stored answer' : 'Answer';
  return `${label}: ${d.answer}. Cites ${cites.length} passage${cites.length === 1 ? '' : 's'}.`;
}

function ProblemNotice({
  problem,
  onRetry,
  noticeRef,
}: {
  problem: AskProblem;
  onRetry: () => void;
  noticeRef: React.Ref<HTMLDivElement>;
}) {
  const text = askProblemText(problem);
  return (
    <div
      className="error ask-problem"
      role="alert"
      tabIndex={-1}
      ref={noticeRef}
      data-testid="ask-error"
      data-code={problem.code}
    >
      <div>
        <strong>{text.title}.</strong> <span>{text.detail}</span>
      </div>
      {text.retryable && (
        <button type="button" className="retry" onClick={onRetry} data-testid="ask-retry">
          Retry
        </button>
      )}
    </div>
  );
}

export function AskApp() {
  const [question, setQuestion] = useState('');
  const [config, setConfig] = useState<LiveConfig>(DEFAULT_CONFIG);
  const [k, setK] = useState(DEFAULT_ASK_K);
  const [picked, setPicked] = useState<QuestionDetail | null>(null);
  const [pickProblem, setPickProblem] = useState<AskProblem | null>(null);
  const [picking, setPicking] = useState(false);
  const [highlight, setHighlight] = useState<number | null>(null);
  const { state, ask, cancel, busy } = useAsk();

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const askRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const answerRef = useRef<HTMLHeadingElement>(null);
  const problemRef = useRef<HTMLDivElement>(null);
  const last = useRef<AskBody | null>(null);

  const pickedMatches = picked !== null && picked.text === question;
  const problem = state.phase === 'error' ? state.problem : pickProblem;

  function run(body: AskBody) {
    last.current = body;
    setHighlight(null);
    setPickProblem(null);
    void ask(body);
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (busy || question.trim().length < 3) return;
    run({ question, config, k, ...(pickedMatches ? { questionId: picked.id } : {}) });
  }

  function onQuestionChange(value: string) {
    setQuestion(value);
    if (picked && value !== picked.text) syncUrl(null);
  }

  function applyQuestion(detail: QuestionDetail) {
    setPicked(detail);
    setQuestion(detail.text);
    syncUrl(detail.id);
  }

  async function onRandom() {
    setPickProblem(null);
    setPicking(true);
    try {
      const page = await api.questions({ random: true });
      const item = page.items[0];
      if (!item) {
        setPickProblem({ code: 'corpus_unavailable', status: 503, retryAfterS: null });
        return;
      }
      applyQuestion(await api.question(item.id));
      inputRef.current?.focus();
    } catch (err) {
      setPickProblem(problemOf(err));
    } finally {
      setPicking(false);
    }
  }

  function onRetry() {
    if (pickProblem) {
      void onRandom();
      return;
    }
    if (last.current) run(last.current);
  }

  function onCancel() {
    cancel();
    inputRef.current?.focus();
  }

  function onCite(chunkId: number) {
    setHighlight(chunkId);
    document.getElementById(passageAnchor(chunkId))?.focus();
  }

  // Deep link: /ask?qid=<HotpotQA id> fills in that question (it does not ask by itself:
  // each ask costs a generation from the daily budget).
  useEffect(() => {
    const qid = new URLSearchParams(window.location.search).get('qid');
    if (!qid || !QUESTION_ID.test(qid)) return;
    let cancelled = false;
    api.question(qid).then(
      (detail) => {
        if (!cancelled) applyQuestion(detail);
      },
      (err: unknown) => {
        if (!cancelled) setPickProblem(problemOf(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  // Focus management: the Ask button is disabled while an ask runs, so focus moves to
  // Cancel; when the ask ends, to the answer (or to the error, below).
  useEffect(() => {
    const active = document.activeElement;
    if (busy) {
      if (active === askRef.current || active === document.body) cancelRef.current?.focus();
    } else if (state.phase === 'done') {
      if (active === null || active === document.body || active === cancelRef.current) {
        answerRef.current?.focus();
      }
    }
  }, [busy, state.phase]);

  // A layout effect, so the alert is focused in the commit that shows it. A plain effect runs
  // in a later task, leaving a gap with focus on <body> (Cancel is already gone).
  useLayoutEffect(() => {
    if (problem) problemRef.current?.focus();
  }, [problem]);

  const status = statusText(state);
  const showAnswer = state.phase === 'generating' || state.done !== null;
  const scoreLabel = state.body ? scoreKind(state.body.config) : 'score';
  const inPrompt = state.passagesInPrompt;
  const cited = new Set(state.done?.citations ?? []);
  const truncated = new Set(state.truncated);

  return (
    <>
      <PageHead title="Ask a question">
        <p>A small model reads the best passages, writes a short answer and cites its sources.</p>
        <form className="search" onSubmit={onSubmit} aria-label="Ask a question">
          <label htmlFor="ask-question" className="sr-only">
            Question
          </label>
          <textarea
            id="ask-question"
            ref={inputRef}
            data-testid="ask-input"
            value={question}
            maxLength={300}
            rows={2}
            readOnly={busy}
            aria-describedby="ask-note"
            placeholder="Type a question, or pick a random one"
            onChange={(e) => onQuestionChange(e.target.value)}
          />
          <div className="controls">
            <label>
              Retrieval
              <select
                value={config}
                disabled={busy}
                onChange={(e) => setConfig(e.target.value as LiveConfig)}
                data-testid="ask-config"
              >
                {CONFIGS.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Passages
              <select
                value={k}
                disabled={busy}
                onChange={(e) => setK(Number(e.target.value))}
                data-testid="ask-k"
              >
                {ASK_KS.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="submit"
              className="primary"
              ref={askRef}
              disabled={busy || question.trim().length < 3}
              data-testid="ask-submit"
            >
              {busy ? 'Asking...' : 'Ask'}
            </button>
            {busy && (
              <button type="button" ref={cancelRef} onClick={onCancel} data-testid="ask-cancel">
                Cancel
              </button>
            )}
            <span className="spacer" />
            <button
              type="button"
              onClick={onRandom}
              disabled={busy || picking}
              data-testid="ask-random"
            >
              Random HotpotQA question
            </button>
          </div>
          <p id="ask-note" className="note" data-testid="ask-note">
            Answers come from a small open-weight model (granite-4.0-micro, 3B parameters) running
            on this server&apos;s CPU with llama.cpp, using only the passages shown. It can be
            wrong, and a crafted question can steer what it says. Check the cited passages.
          </p>
          <p className="hint">
            Free-text questions far from the corpus get &quot;no confident answer&quot; without
            running the model; dataset questions always run it. Passages: how many retrieved
            paragraphs go into the prompt (3 is the measured default).
          </p>
        </form>
      </PageHead>
      <div className="app split">
        <div className="split-side">
          {pickedMatches && (
            <section className="picked" data-testid="ask-picked" aria-label="Picked question">
              <span className="badge">{picked.type}</span> HotpotQA question{' '}
              <code>{picked.id}</code>. Its gold answer is shown after the model answers.
            </section>
          )}

          <p className="ask-status" role="status" data-testid="ask-status">
            {status}
            {state.phase === 'done' && <span className="sr-only"> {doneAnnouncement(state)}</span>}
          </p>

          {problem && <ProblemNotice problem={problem} onRetry={onRetry} noticeRef={problemRef} />}

          {showAnswer && (
            <AskAnswer
              phase={state.phase}
              partial={state.partial}
              done={state.done}
              results={state.results}
              passagesInPrompt={state.passagesInPrompt}
              onCite={onCite}
              headingRef={answerRef}
            />
          )}

          {state.done && <AskTimings timings={state.done.timings} />}
          {state.phase === 'idle' && !problem && (
            <p className="empty">The answer and the passages it used will appear here.</p>
          )}
        </div>

        {state.results && state.results.length > 0 && (
          <section aria-labelledby="ask-passages-h" data-testid="ask-passages">
            <h2 id="ask-passages-h">Passages</h2>
            <p className="hint">
              {state.done?.outcome === 'stored'
                ? 'The model was not run now; the stored answer was generated from the passages marked "in prompt", numbered as it saw them.'
                : state.done && state.done.outcome !== 'answered'
                  ? 'What retrieval found. The model was not run.'
                  : 'The model sees only the passages marked "in prompt", numbered as it sees them.'}{' '}
              Score: {scoreLabel}.
            </p>
            <ol className="results">
              {state.results.map((r) => {
                const idx = inPrompt ? inPrompt.indexOf(r.chunkId) : -1;
                return (
                  <Passage
                    key={r.chunkId}
                    result={r}
                    scoreLabel={scoreLabel}
                    anchorId={passageAnchor(r.chunkId)}
                    highlighted={highlight === r.chunkId}
                    tags={
                      <>
                        {idx >= 0 && (
                          <span className="badge" data-testid="in-prompt">
                            [{idx + 1}] in prompt
                          </span>
                        )}
                        {inPrompt && idx < 0 && (
                          <span className="badge offline-badge" data-testid="not-in-prompt">
                            not in prompt (did not fit)
                          </span>
                        )}
                        {truncated.has(r.chunkId) && (
                          <span className="badge" data-testid="truncated">
                            shortened to fit
                          </span>
                        )}
                        {cited.has(r.chunkId) && (
                          <span className="badge live-badge" data-testid="cited-badge">
                            cited
                          </span>
                        )}
                      </>
                    }
                  />
                );
              })}
            </ol>
          </section>
        )}
      </div>
    </>
  );
}
