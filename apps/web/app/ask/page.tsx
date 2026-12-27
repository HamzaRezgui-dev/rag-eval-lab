import type { Metadata } from 'next';
import { AskApp } from '@/components/ask/AskApp';
import { PageHead } from '@/components/PageHead';

export const metadata: Metadata = { title: 'Ask' };

export default function AskPage() {
  return (
    <>
      <PageHead title="Ask" />
      <AskApp />
    </>
  );
}
