import { hasModelAnswer, isNotInPassages, type AskDoneEvent } from '@/lib/ask';
import type { SearchResult } from '@/lib/types';
import type { AskPhase } from './useAsk';

export interface ResolvedCitation {
  chunkId: number;
  /** 1-based passage number in the prompt; null when the id is not a prompt passage. */
  n: number | null;
  result: SearchResult | null;
  valid: boolean;
}

/** Citation ids from done, checked against the passages this ask actually retrieved and
 * put in the prompt. Anything else is shown as unknown, never as a link (PI-7). */
export function resolveCitations(
  citations: number[],
  results: SearchResult[] | null,
  passagesInPrompt: number[] | null,
): ResolvedCitation[] {
  const seen = new Set<number>();
  return citations
    .filter((id) => (seen.has(id) ? false : (seen.add(id), true)))
    .map((chunkId) => {
      const result = results?.find((r) => r.chunkId === chunkId) ?? null;
      const idx = passagesInPrompt?.indexOf(chunkId) ?? -1;
      const n = idx >= 0 ? idx + 1 : null;
      return { chunkId, n, result, valid: result !== null && n !== null };
    });
}

export const passageAnchor = (chunkId: number) => `ask-passage-${chunkId}`;

interface Props {
  phase: AskPhase;
  partial: string;
  done: AskDoneEvent | null;
  results: SearchResult[] | null;
  passagesInPrompt: number[] | null;
  onCite: (chunkId: number) => void;
  /** The "Answer" heading, focused when an ask finishes (focus management). */
  headingRef?: React.Ref<HTMLHeadingElement>;
}

const LABEL =
  'Answers here come from a small local model (granite-4.0-micro, 3B) reading the passages below. They can be wrong.';

/**
 * The labeled answer component, the only place model text appears (XSS-4). Every string
 * is a React text node in an element with `white-space: pre-wrap`: no HTML, no markdown,
 * no autolinking. The streaming text is not a live region (no per-token announcements);
 * AskApp's status region announces the finished answer once.
 */
export function AskAnswer({
  phase,
  partial,
  done,
  results,
  passagesInPrompt,
  onCite,
  headingRef,
}: Props) {
  const streaming = phase === 'generating';
  const cites = done ? resolveCitations(done.citations, results, passagesInPrompt) : [];
  const supported = cites.some((c) => c.valid);

  let body: React.ReactNode = null;
  if (streaming) {
    body =
      partial === '' ? (
        <p className="answer-wait" data-testid="answer-wait">
          Reading the passages (prompt processing takes a few seconds on this CPU)...
        </p>
      ) : (
        <p className="answer-text streaming" data-testid="answer-text">
          {partial}
          <span className="caret" aria-hidden="true" />
        </p>
      );
  } else if (done?.outcome === 'low_relevance') {
    body = (
      <div className="answer-none" data-testid="answer-low-relevance">
        <p className="answer-none-title">No confident answer</p>
        <p>
          The best passages found are not close enough to this question, so the model was not asked.
          This demo answers questions about the HotpotQA Wikipedia paragraphs; try one of those, or
          pick a dataset question.
        </p>
      </div>
    );
  } else if (done?.outcome === 'no_passages') {
    body = (
      <div className="answer-none" data-testid="answer-no-passages">
        <p className="answer-none-title">Nothing to answer from</p>
        <p>Retrieval found no passage for this question, so no answer was generated.</p>
      </div>
    );
  } else if (hasModelAnswer(done) && !supported) {
    const abstained = isNotInPassages(done.answer);
    body = (
      <div className="answer-none" data-testid="answer-unsupported">
        <p className="answer-none-title">Not supported by the shown passages</p>
        <p>
          {abstained
            ? 'The model found no answer in the passages.'
            : 'The model cited no passage for its text, so it is not shown as an answer.'}
        </p>
        {!abstained && done.answer !== '' && (
          <details className="unsupported-text">
            <summary>Show the uncited model text</summary>
            <p className="answer-text muted" data-testid="unsupported-text">
              {done.answer}
            </p>
          </details>
        )}
      </div>
    );
  } else if (hasModelAnswer(done)) {
    body = (
      <p className="answer-text" data-testid="answer-text">
        {done.answer}
      </p>
    );
  }

  return (
    <section
      className="answer-card"
      aria-labelledby="answer-h"
      aria-busy={streaming}
      data-testid="answer"
    >
      <h3 id="answer-h" className="h3" tabIndex={-1} ref={headingRef}>
        Answer
      </h3>
      <p className="answer-label" data-testid="answer-label">
        {LABEL}
      </p>
      {done?.outcome === 'stored' && done.stored && (
        <p className="answer-stored" data-testid="answer-stored">
          <strong>Stored answer.</strong> The demo has used its generation budget for today, so the
          model was not run now. This is the answer it gave to this question in the eval run{' '}
          <code>{done.stored.configName}</code> ({done.stored.subset}), from the same passages.
        </p>
      )}
      {body}
      {done && cites.length > 0 && (
        <div className="citations" data-testid="citations">
          <h4>Cited passages</h4>
          <ul>
            {cites.map((c) =>
              c.valid && c.result ? (
                <li key={c.chunkId}>
                  <a
                    href={`#${passageAnchor(c.chunkId)}`}
                    className="cite"
                    data-testid="citation"
                    onClick={(e) => {
                      e.preventDefault();
                      onCite(c.chunkId);
                    }}
                  >
                    <span className="cite-n">[{c.n}]</span> {c.result.title}
                  </a>
                </li>
              ) : (
                <li key={c.chunkId}>
                  <span className="badge cite-invalid" data-testid="citation-invalid">
                    unknown passage {c.chunkId}
                  </span>{' '}
                  <span className="hint-inline">not one of the passages shown</span>
                </li>
              ),
            )}
          </ul>
        </div>
      )}
      {done?.gold && (
        <p className="gold-answer" data-testid="ask-gold">
          HotpotQA gold answer: <strong>{done.gold.answer}</strong>
        </p>
      )}
    </section>
  );
}
