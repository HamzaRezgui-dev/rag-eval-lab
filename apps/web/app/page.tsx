import Link from 'next/link';
import { redirect } from 'next/navigation';
import { HomeExamples } from '@/components/home/HomeExamples';
import { HomeFinding } from '@/components/home/HomeFinding';
import { legacySearchUrl, type RawParams } from '@/lib/params';

export default async function Home({ searchParams }: { searchParams: Promise<RawParams> }) {
  // Search lived at / until 2026-12: links like /?qid=... keep working.
  const moved = legacySearchUrl(await searchParams);
  if (moved) redirect(moved);

  return (
    <>
      <div className="page-head home-head">
        <div className="wrap">
          <h1>Two passages, one answer</h1>
          <p>
            Some questions need facts from two different Wikipedia pages. This lab tests which
            search method finds both, on 2,000 questions, using open models on an ordinary CPU.
          </p>
        </div>
      </div>
      <HomeExamples />
      <HomeFinding />
      <section className="wrap section" aria-labelledby="how-h">
        <h2 id="how-h">How it works</h2>
        <ol className="steps">
          <li>
            <h3>Question</h3>
            <p>Pick one from the HotpotQA dataset, or type your own.</p>
          </li>
          <li>
            <h3>Search</h3>
            <p>Three methods rank 19,327 passages.</p>
            <p className="hint">bge-small, pgvector, Postgres</p>
          </li>
          <li>
            <h3>Answer</h3>
            <p>A small language model reads the best passages and cites them.</p>
            <p className="hint">Granite 4.0 Micro, llama.cpp</p>
          </li>
          <li>
            <h3>Score</h3>
            <p>Stored runs check every method against the known passages and answers.</p>
          </li>
        </ol>
      </section>
      <nav className="wrap doors" aria-label="Where to go next">
        <Link href="/ask">
          <strong>Ask a question</strong>
          Watch the model write an answer and show its sources.
        </Link>
        <Link href="/eval">
          <strong>See all the results</strong>
          Compare quality, speed and question types.
        </Link>
      </nav>
    </>
  );
}
