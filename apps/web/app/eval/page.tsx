import type { Metadata } from 'next';
import { EvalDashboard } from '@/components/eval/EvalDashboard';
import { parseEvalPage, type RawParams } from '@/lib/params';

export const metadata: Metadata = { title: 'Eval lab - rag-eval-lab' };

export default async function EvalPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const { subset, metric } = parseEvalPage(await searchParams);
  return <EvalDashboard initialSubset={subset} initialMetric={metric} />;
}
