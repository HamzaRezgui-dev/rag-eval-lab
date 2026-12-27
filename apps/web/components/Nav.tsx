'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

const TABS = [
  { href: '/', label: 'Home', match: (p: string) => p === '/' },
  { href: '/search', label: 'Search', match: (p: string) => p.startsWith('/search') },
  { href: '/ask', label: 'Ask', match: (p: string) => p.startsWith('/ask') },
  { href: '/eval', label: 'Eval lab', match: (p: string) => p.startsWith('/eval') },
];

export function Nav() {
  const pathname = usePathname() ?? '/';
  return (
    <nav aria-label="Main" className="tabs">
      {TABS.map((t) => (
        <Link
          key={t.href}
          href={t.href}
          className="tab"
          aria-current={t.match(pathname) ? 'page' : undefined}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
