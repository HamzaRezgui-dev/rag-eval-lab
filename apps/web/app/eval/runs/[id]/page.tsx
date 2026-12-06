import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { FailureExplorer } from '@/components/eval/FailureExplorer';
import { UUID, parseResultsPage, type RawParams } from '@/lib/params';

export const metadata: Metadata = { title: 'Failure explorer - rag-eval-lab' };

export default async function RunPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<RawParams>;
}) {
  const { id } = await params;
  const runId = id.toLowerCase();
  if (!UUID.test(runId)) notFound();
  return (
    <FailureExplorer key={runId} runId={runId} initial={parseResultsPage(await searchParams)} />
  );
}
