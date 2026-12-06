import { SearchApp } from '@/components/SearchApp';
import { parseSearchPage, type RawParams } from '@/lib/params';

export default async function Home({ searchParams }: { searchParams: Promise<RawParams> }) {
  const { config, k } = parseSearchPage(await searchParams);
  return <SearchApp initialConfig={config} initialK={k} />;
}
