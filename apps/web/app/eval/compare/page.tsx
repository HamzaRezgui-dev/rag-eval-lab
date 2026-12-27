import type { Metadata } from 'next';
import Link from 'next/link';
import { CompareView } from '@/components/eval/CompareView';
import { PageHead } from '@/components/PageHead';
import { parseCompareIds, type RawParams } from '@/lib/params';

export const metadata: Metadata = { title: 'Compare runs' };

export default async function ComparePage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const ids = parseCompareIds(await searchParams);
  if (!ids) {
    return (
      <>
        <PageHead title="Compare two runs" />
        <div className="eval">
          <p className="empty">
            Pick two runs in the <Link href="/eval">Eval lab</Link> table to compare them.
          </p>
        </div>
      </>
    );
  }
  // key: a new pair of ids starts from a fresh loading state.
  return <CompareView key={ids.join(',')} ids={ids} />;
}
