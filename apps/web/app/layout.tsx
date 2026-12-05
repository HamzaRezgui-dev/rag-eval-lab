import type { Metadata } from 'next';
import { headers } from 'next/headers';
import './globals.css';

export const metadata: Metadata = {
  title: 'rag-eval-lab',
  description:
    'Retrieval evaluation lab over HotpotQA, running on open-weight models on a CPU box.',
  referrer: 'strict-origin-when-cross-origin',
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Reading request headers makes every page dynamic, which the nonce CSP needs.
  await headers();
  return (
    <html lang="en">
      <body>
        <header className="top">
          <h1>rag-eval-lab</h1>
          <p>
            Multi-hop retrieval over HotpotQA. Milestone 1: Postgres full-text search (lexical,
            BM25-like but not BM25).
          </p>
        </header>
        <main>{children}</main>
        <footer className="footer" data-testid="attribution">
          Questions and paragraphs from HotpotQA (Yang et al., 2018), licensed{' '}
          <a href="https://creativecommons.org/licenses/by-sa/4.0/" rel="noopener noreferrer">
            CC BY-SA 4.0
          </a>
          ; paragraph text from Wikipedia, CC BY-SA. Modified: paragraphs deduplicated and merged
          into a single pool. Code: MIT.
        </footer>
      </body>
    </html>
  );
}
