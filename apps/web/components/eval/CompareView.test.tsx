/** @vitest-environment jsdom */
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_DENSE, RUN_HYBRID, comparison, runRerankDetail } from '@/test/fixtures';
import { calls, json, mockFetch } from '@/test/mock-fetch';
import { CompareView } from './CompareView';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const rows = (group: string) =>
  within(screen.getByTestId(`compare-${group}`))
    .getAllByRole('row')
    .slice(1)
    .map((r) => [...r.children].map((c) => c.textContent));

describe('CompareView', () => {
  it('shows both runs and the API deltas (B - A) per question type', async () => {
    const fetch = mockFetch(() => json(comparison));
    render(<CompareView ids={[RUN_DENSE, RUN_HYBRID]} />);
    await screen.findByTestId('compare-overall');
    expect(calls(fetch)).toEqual([['GET', `/api/runs/compare?ids=${RUN_DENSE}%2C${RUN_HYBRID}`]]);
    expect(within(screen.getByTestId('run-card-A')).getByText('dense:bge')).toBeTruthy();
    expect(within(screen.getByTestId('run-card-B')).getByText('hybrid')).toBeTruthy();
    // n is in the caption, not a metric row; metrics in display order.
    expect(rows('overall')).toEqual([
      ['both-hit@10', '0.731', '0.581', '−0.150'],
      ['MRR', '0.920', '0.680', '−0.240'],
    ]);
    expect(screen.getByTestId('compare-overall').querySelector('caption')?.textContent).toContain(
      'n = 2000 (A), 2000 (B)',
    );
    expect(rows('comparison')).toEqual([['both-hit@10', '0.880', '0.900', '+0.020']]);
    const neg = within(screen.getByTestId('compare-bridge')).getByText('−0.161');
    expect(neg.className).toContain('neg');
    expect(screen.queryByTestId('corpus-warning')).toBeNull();
  });

  it('table headers are real header cells (columns and row headers)', async () => {
    mockFetch(() => json(comparison));
    render(<CompareView ids={[RUN_DENSE, RUN_HYBRID]} />);
    const table = await screen.findByTestId('compare-overall');
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Metric', 'A', 'B', 'Δ B minus A']);
    expect(within(table).getAllByRole('rowheader')).toHaveLength(2);
  });

  it('warns when the runs searched different corpora', async () => {
    mockFetch(() => json({ ...comparison, sameCorpus: false, b: runRerankDetail }));
    render(<CompareView ids={[RUN_DENSE, RUN_HYBRID]} />);
    expect((await screen.findByTestId('corpus-warning')).textContent).toContain('Not comparable');
    expect(screen.getByText(/Evaluated offline only/)).toBeTruthy();
  });

  it('links to the swapped comparison and to both failure explorers', async () => {
    mockFetch(() => json(comparison));
    render(<CompareView ids={[RUN_DENSE, RUN_HYBRID]} />);
    expect((await screen.findByTestId('swap')).getAttribute('href')).toBe(
      `/eval/compare?ids=${RUN_HYBRID},${RUN_DENSE}`,
    );
    expect(screen.getByRole('link', { name: 'Failures of run A' }).getAttribute('href')).toBe(
      `/eval/runs/${RUN_DENSE}`,
    );
  });

  it('a 404 says the run may be gone', async () => {
    mockFetch(() => json({ code: 'not_found', message: 'Not found.' }, 404));
    render(<CompareView ids={[RUN_DENSE, RUN_HYBRID]} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('may no longer exist');
    expect(within(alert).queryByRole('button')).toBeNull();
  });
});
