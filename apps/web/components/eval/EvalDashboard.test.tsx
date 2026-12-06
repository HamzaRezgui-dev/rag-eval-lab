/** @vitest-environment jsdom */
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_DENSE, RUN_RERANK, latestRuns } from '@/test/fixtures';
import { calls, json, mockFetch } from '@/test/mock-fetch';
import { EvalDashboard } from './EvalDashboard';

beforeEach(() => window.history.replaceState(null, '', '/eval'));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const renderDashboard = () =>
  render(<EvalDashboard initialSubset="dev2000" initialMetric="both_hit@10" />);

const rowNames = () =>
  screen
    .getAllByTestId('run-row')
    .map((r) => within(r).getByRole('rowheader').querySelector('code')?.textContent);

describe('EvalDashboard', () => {
  it('loads the latest runs of dev2000 and sorts them by the overall metric', async () => {
    const fetch = mockFetch(() => json(latestRuns));
    renderDashboard();
    expect(screen.getByRole('status').textContent).toContain('Loading runs');
    const table = await screen.findByRole('table');
    expect(calls(fetch)).toEqual([['GET', '/api/runs/latest?subset=dev2000']]);
    expect(rowNames()).toEqual(['dense:bge', 'hybrid_rerank', 'hybrid', 'fts']);
    // Column headers carry the group and its n (same for every run of the subset).
    const headers = within(table)
      .getAllByRole('columnheader')
      .map((h) => h.textContent);
    expect(headers).toEqual(
      expect.arrayContaining(['Overalln = 2000', 'Bridgen = 1600', 'Comparisonn = 400']),
    );
  });

  it('shows the API values for overall, bridge and comparison, and marks the best', async () => {
    mockFetch(() => json(latestRuns));
    renderDashboard();
    await screen.findByRole('table');
    const dense = screen.getAllByTestId('run-row')[0];
    const cells = within(dense)
      .getAllByRole('cell')
      .map((c) => c.textContent);
    expect(cells).toEqual(
      expect.arrayContaining(['0.700 (best)', '0.650 (best)', '0.900 (best)', '12 ms']),
    );
  });

  it('marks offline-only configs and explains why', async () => {
    mockFetch(() => json(latestRuns));
    renderDashboard();
    await screen.findByRole('table');
    const rerank = screen.getAllByTestId('run-row')[1];
    expect(within(rerank).getByTestId('offline-badge').textContent).toBe('evaluated offline');
    expect(within(rerank).getByRole('rowheader').textContent).toContain('top 20 reranked');
    expect(screen.getByText(/Evaluated offline only: too expensive/)).toBeTruthy();
    expect(screen.getAllByTestId('offline-badge')).toHaveLength(1);
  });

  it('switching the metric re-sorts without refetching and updates the URL', async () => {
    const fetch = mockFetch(() => json(latestRuns));
    renderDashboard();
    await screen.findByRole('table');
    await userEvent.setup().selectOptions(screen.getByRole('combobox', { name: 'Metric' }), 'mrr');
    expect(screen.getByRole('table').querySelector('caption')?.textContent).toContain('MRR');
    expect(within(screen.getAllByTestId('run-row')[0]).getAllByRole('cell')[1].textContent).toBe(
      '0.780 (best)',
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe('?subset=dev2000&metric=mrr');
  });

  it('selecting two runs links to the comparison (A = first selected) and caps at two', async () => {
    mockFetch(() => json(latestRuns));
    renderDashboard();
    await screen.findByRole('table');
    const user = userEvent.setup();
    expect(screen.queryByTestId('compare-link')).toBeNull();
    await user.click(
      screen.getByRole('checkbox', { name: 'Select dense:bge (HNSW) for comparison' }),
    );
    await user.click(
      screen.getByRole('checkbox', {
        name: 'Select hybrid_rerank (HNSW, top 20 reranked) for comparison',
      }),
    );
    expect(screen.getByTestId('compare-link').getAttribute('href')).toBe(
      `/eval/compare?ids=${RUN_DENSE},${RUN_RERANK}`,
    );
    const fts = screen.getByRole('checkbox', {
      name: 'Select fts (full-text) for comparison',
    }) as HTMLInputElement;
    expect(fts.disabled).toBe(true);
  });

  it('links every run to its failure explorer', async () => {
    mockFetch(() => json(latestRuns));
    renderDashboard();
    await screen.findByRole('table');
    expect(
      screen.getByRole('link', { name: 'Failures of dense:bge (HNSW)' }).getAttribute('href'),
    ).toBe(`/eval/runs/${RUN_DENSE}`);
  });

  it('changing the subset refetches; an empty subset has an explicit empty state', async () => {
    const fetch = mockFetch((url) =>
      json(url.searchParams.get('subset') === 'full' ? { items: [] } : latestRuns),
    );
    renderDashboard();
    await screen.findByRole('table');
    await userEvent.setup().selectOptions(screen.getByRole('combobox', { name: 'Subset' }), 'full');
    expect((await screen.findByTestId('runs-empty')).textContent).toContain('full subset');
    expect(calls(fetch)[1]).toEqual(['GET', '/api/runs/latest?subset=full']);
  });

  it('a 503 db_timeout shows a retryable error', async () => {
    let n = 0;
    mockFetch(() =>
      n++ === 0
        ? json({ code: 'db_timeout', message: 'x' }, 503, { 'retry-after': '1' })
        : json(latestRuns),
    );
    renderDashboard();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Retry in 1 s.');
    await userEvent.setup().click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('table')).toBeTruthy();
  });
});
