import type { Metadata } from 'next';
import { AskApp } from '@/components/ask/AskApp';

export const metadata: Metadata = { title: 'Ask - rag-eval-lab' };

export default function AskPage() {
  return <AskApp />;
}
