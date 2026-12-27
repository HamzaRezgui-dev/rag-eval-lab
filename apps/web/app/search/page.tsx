import type { Metadata } from 'next';
import { PageHead } from '@/components/PageHead';
import { SearchApp } from '@/components/SearchApp';
import { parseSearchPage, type RawParams } from '@/lib/params';

export const metadata: Metadata = { title: 'Search' };

export default async function SearchPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const { config, k } = parseSearchPage(await searchParams);
  return (
    <>
      <PageHead title="Search" />
      <SearchApp initialConfig={config} initialK={k} />
    </>
  );
}
