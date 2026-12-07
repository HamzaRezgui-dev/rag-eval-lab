/** @vitest-environment jsdom */
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_DENSE, RUN_HYBRID, comparison } from '@/test/fixtures';
import type { CompareRow } from '@/lib/types';
import { json, mockFetch } from '@/test/mock-fetch';
import { CompareView } from './CompareView';

/**
 * Sign and colour of the deltas (M3 test pass). Every delta shown is the API's (b - a);
 * the UI rounds and colours it, and never recomputes it from a and b.
 */
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const row = (metric: string, a: number | null, b: number | null, delta: number | null) =>
  ({ group: 'overall', metric, a, b, delta }) as CompareRow;

async function cells(rows: CompareRow[]) {
  mockFetch(() => json({ ...comparison, rows }));
  render(<CompareView ids={[RUN_DENSE, RUN_HYBRID]} />);
  const table = await screen.findByTestId('compare-overall');
  return within(table)
    .getAllByRole('row')
    .slice(1)
    .map((r) => {
      const d = r.children[3] as HTMLElement;
      return { metric: r.children[0].textContent, text: d.textContent, cls: d.className };
    });
}

const colour = (cls: string) => (cls.includes('pos') ? 'pos' : cls.includes('neg') ? 'neg' : '');

describe('CompareView deltas', () => {
  it.each<[number | null, string, string]>([
    [0.15, '+0.150', 'pos'],
    [-0.15, '−0.150', 'neg'],
    [0, '0.000', ''],
    [0.0004, '0.000', ''], // rounds to zero: neither "+0.000" nor green
    [-0.0004, '0.000', ''], // never "−0.000"
    [0.0006, '+0.001', 'pos'],
    [-0.0006, '−0.001', 'neg'],
    [null, '-', ''],
  ])('delta %p is shown as %p with colour %p', async (delta, text, c) => {
    const [cell] = await cells([row('mrr', 0.5, 0.5, delta)]);
    expect(cell.text).toBe(text);
    expect(colour(cell.cls)).toBe(c);
  });

  it('a negative delta uses a real minus sign, not a hyphen', async () => {
    const [cell] = await cells([row('mrr', 0.9, 0.7, -0.2)]);
    expect(cell.text?.startsWith('−')).toBe(true);
  });

  it("shows the API's delta even when it is not b - a (no client-side recomputation)", async () => {
    // a deliberately inconsistent row: b - a would be +0.200
    const [cell] = await cells([row('mrr', 0.5, 0.7, 0.123)]);
    expect(cell.text).toBe('+0.123');
    expect(cell.text).not.toBe('+0.200');
  });

  it('a missing a or b value is a dash, and its delta stays the API value', async () => {
    const [cell] = await cells([row('mrr', null, 0.7, null)]);
    expect(cell.text).toBe('-');
    expect(screen.getAllByText('-').length).toBeGreaterThanOrEqual(2);
  });

  it('n is never a metric row, whatever its delta', async () => {
    const rows = await cells([row('n', 100, 80, -20), row('mrr', 0.5, 0.6, 0.1)]);
    expect(rows.map((r) => r.metric)).toEqual(['MRR']);
  });
});
