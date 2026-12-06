import { sentenceSegments, wikipediaUrl } from '@/lib/text';
import type { SearchResult } from '@/lib/types';

/** One retrieved paragraph. Text only: React escapes every string (XSS-1). */
export function Passage({
  result,
  scoreLabel = 'score',
}: {
  result: SearchResult;
  scoreLabel?: string;
}) {
  const isGold = result.gold?.isGold === true;
  const segments = sentenceSegments(result.sentences, result.gold?.sentIds);
  return (
    <li className={isGold ? 'passage gold' : 'passage'} data-testid="result" data-gold={isGold}>
      <div className="passage-head">
        <span className="rank">#{result.rank}</span>
        <a
          className="title"
          href={wikipediaUrl(result.title)}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="result-title"
        >
          {result.title}
        </a>
        {isGold && (
          <span className="badge gold-badge" data-testid="gold-badge">
            gold
          </span>
        )}
        <span className="score">
          <span className="sr-only">{scoreLabel} </span>
          {result.score.toFixed(3)}
        </span>
      </div>
      <p className="passage-text" data-testid="result-text">
        {segments.map((s, i) =>
          s.gold ? (
            <mark key={i} data-testid="gold-sentence">
              {s.text}
            </mark>
          ) : (
            <span key={i}>{s.text}</span>
          ),
        )}
      </p>
      <p className="license">Wikipedia text via HotpotQA, CC BY-SA 4.0</p>
    </li>
  );
}
