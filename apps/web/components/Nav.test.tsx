/** @vitest-environment jsdom */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Nav } from './Nav';

const pathname = vi.hoisted(() => ({ value: '/' }));
vi.mock('next/navigation', () => ({ usePathname: () => pathname.value }));

afterEach(cleanup);

describe('Nav', () => {
  it.each([
    ['/', 'Home'],
    ['/search', 'Search'],
    ['/ask', 'Ask'],
    ['/eval', 'Eval lab'],
    ['/eval/runs/0b6f3c4e-1d2a-4f5b-9c8d-7e6f5a4b3c2d', 'Eval lab'],
  ])('on %s marks %s as the current page', (path, current) => {
    pathname.value = path;
    render(<Nav />);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    const active = [...nav.querySelectorAll('a[aria-current="page"]')].map((a) => a.textContent);
    expect(active).toEqual([current]);
  });
});
