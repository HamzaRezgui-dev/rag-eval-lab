'use client';

import Link from 'next/link';
import { useState } from 'react';
import data from '@/lib/home-examples.json';
import { METHODS, METHOD_NAME } from '@/lib/methods';

type Example = (typeof data.items)[number];
type ExamplePassage = Example['passages'][number];

/** Above this many characters only the supporting sentences are shown, the rest as "…". */
const FULL_TEXT_LIMIT = 430;

function PassageText({ passage }: { passage: ExamplePassage }) {
  const full = passage.sentences.join('').length <= FULL_TEXT_LIMIT;
  const parts: React.ReactNode[] = [];
  let skipped = false;
  passage.sentences.forEach((s, i) => {
    if (passage.sentIds.includes(i)) {
      if (skipped) parts.push('… ');
      skipped = false;
      parts.push(<mark key={i}>{s.trim()}</mark>, ' ');
    } else if (full) {
      parts.push(`${s.trim()} `);
    } else {
      skipped = true;
    }
  });
  if (skipped) parts.push('…');
  return <p>{parts}</p>;
}

const FOUND = ['Found neither', 'Found one of two', 'Found both'];

/** Real questions with their two passages, and what each method returned for them. */
export function HomeExamples() {
  const [index, setIndex] = useState(0);
  const ex = data.items[index];
  const date = new Date(`${data.capturedAt}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });

  return (
    <>
      <section className="band stage" aria-label="Example question">
        <div className="wrap">
          <div className="pills" role="group" aria-label="Choose an example">
            {data.items.map((item, i) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={i === index}
                onClick={() => setIndex(i)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <h2 className="stage-question" data-testid="example-question">
            {ex.question}
          </h2>
          {/* key: the highlight animation replays for a new question */}
          <div className="pair" key={ex.id}>
            {ex.passages.map((p) => (
              <article key={p.title} className="sheet">
                <h3>{p.title}</h3>
                <PassageText passage={p} />
              </article>
            ))}
          </div>
          <svg className="join" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">
            <path d="M23 0C23 30 50 14 50 40M77 0C77 30 50 14 50 40" />
          </svg>
        </div>
      </section>
      <div className="answer-seam">
        <p className="joined-answer" aria-live="polite" data-testid="example-answer">
          <small>Answer</small> {ex.answer}
        </p>
      </div>

      <section className="wrap section" aria-labelledby="found-h">
        <h2 id="found-h">Did the search find both?</h2>
        <p className="lead">
          The first ten results from each method for this question. The highlighted ones are the
          passages above.
        </p>
        <div className="rank-lists" role="group" aria-label="Results by method" tabIndex={0}>
          {METHODS.map((m) => {
            const { results, totalMs } = ex.methods[m];
            const n = results.filter((r) => r.gold).length;
            return (
              <div key={m} className="rank-list" data-testid={`example-${m}`}>
                <h3>{METHOD_NAME[m]}</h3>
                <p>
                  {FOUND[n]} in {totalMs} ms
                </p>
                <ol>
                  {results.map((r, i) => (
                    <li key={i} className={r.gold ? 'hit' : undefined}>
                      <span aria-hidden="true">{i + 1}</span>
                      <span>
                        {r.title}
                        {r.gold && <span className="sr-only"> (needed passage)</span>}
                      </span>
                    </li>
                  ))}
                </ol>
              </div>
            );
          })}
        </div>
        <p className="hint">
          One search each on the live server, {date}.{' '}
          <Link href={`/search?qid=${ex.id}`}>Run this question now</Link>
        </p>
      </section>
    </>
  );
}
