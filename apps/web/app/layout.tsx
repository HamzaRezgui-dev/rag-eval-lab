import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { Nav } from '@/components/Nav';
// Self-hosted fonts (OFL-1.1): the CSP allows fonts from this origin only.
import '@fontsource-variable/figtree/wght.css';
import '@fontsource-variable/gabarito/wght.css';
import './globals.css';
import './site.css';

export const metadata: Metadata = {
  title: { default: 'RAG Evaluation Lab', template: '%s - RAG Evaluation Lab' },
  description:
    'Which search method finds both passages a question needs? Measured on 2,000 HotpotQA ' +
    'questions with open-weight models on a CPU.',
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
          <div className="wrap">
            <Link href="/" className="brand">
              RAG <span>Evaluation</span> Lab
            </Link>
            <Nav />
          </div>
        </header>
        <main id="main">{children}</main>
        <footer className="footer" data-testid="attribution">
          <p className="wrap">
            Questions and paragraphs from HotpotQA (Yang et al., 2018), licensed{' '}
            <a href="https://creativecommons.org/licenses/by-sa/4.0/" rel="noopener noreferrer">
              CC BY-SA 4.0
            </a>
            ; paragraph text from Wikipedia, CC BY-SA. Modified: paragraphs deduplicated and merged
            into a single pool. Code: MIT. Built by{' '}
            <a href="https://hamzabuilds.dev" rel="noopener noreferrer">
              Hamza Rezgui
            </a>
            .
          </p>
        </footer>
      </body>
    </html>
  );
}
