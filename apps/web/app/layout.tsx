import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { Nav } from '@/components/Nav';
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
        <a className="skip" href="#main">
          Skip to content
        </a>
        <header className="top">
          <div className="brand">
            <h1>rag-eval-lab</h1>
            <p>
              Multi-hop retrieval over HotpotQA, measured with stored and reproducible eval runs.
              Open-weight models on a CPU-only box: Postgres full-text search, dense (bge-small,
              ONNX) and hybrid (RRF) live, plus cited answers from a 3B model on llama.cpp.
            </p>
          </div>
          <Nav />
        </header>
        <main id="main">{children}</main>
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
