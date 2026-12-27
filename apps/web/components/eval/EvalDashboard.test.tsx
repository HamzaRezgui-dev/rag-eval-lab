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
    expect(calls(fetch)).toEqual([['GET', '/api/runs/latest']]);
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

  const subsetOptions = () =>
    [...(screen.getByRole('combobox', { name: 'Subset' }) as HTMLSelectElement).options].map(
      (o) => [o.value, o.disabled],
    );

  it('offers dev2000 and full, never ci; a subset without runs cannot be picked', async () => {
    const ci = { ...latestRuns.items[0], id: 'ci-run', subset: 'ci' };
    mockFetch(() => json({ items: [...latestRuns.items, ci] }));
    renderDashboard();
    await screen.findByRole('table');
    expect(subsetOptions()).toEqual([
      ['dev2000', false],
      ['full', true],
    ]);
    expect(screen.getByRole('option', { name: /^full .*: not evaluated yet$/ })).toBeTruthy();
    // Runs of another subset never mix into the table.
    expect(screen.getAllByTestId('run-row')).toHaveLength(latestRuns.items.length);
  });

  it('switching to full shows its runs, without another request', async () => {
    const full = { ...latestRuns.items[0], id: 'full-run', subset: 'full' };
    const fetch = mockFetch(() => json({ items: [...latestRuns.items, full] }));
    renderDashboard();
    await screen.findByRole('table');
    await userEvent.setup().selectOptions(screen.getByRole('combobox', { name: 'Subset' }), 'full');
    expect(screen.getAllByTestId('run-row')).toHaveLength(1);
    expect(window.location.search).toBe('?subset=full&metric=both_hit%4010');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('a link to a subset without runs has an explicit empty state and a way out', async () => {
    mockFetch(() => json(latestRuns));
    render(<EvalDashboard initialSubset="ci" initialMetric="both_hit@10" />);
    expect((await screen.findByTestId('runs-empty')).textContent).toContain('ci subset');
    expect(subsetOptions()).toEqual([
      ['dev2000', false],
      ['full', true],
      ['ci', false],
    ]);
  });

  it('the cutoff buttons drive the charts and the table; other metrics keep the cutoff', async () => {
    mockFetch(() => json(latestRuns));
    renderDashboard();
    await screen.findByRole('table');
    const user = userEvent.setup();
    const pressed = () =>
      within(screen.getByRole('group', { name: 'Results read' }))
        .getAllByRole('button')
        .filter((b) => b.getAttribute('aria-pressed') === 'true')
        .map((b) => b.textContent);
    expect(pressed()).toEqual(['Top 10']);
    await user.click(screen.getByRole('button', { name: 'Top 5' }));
    expect(pressed()).toEqual(['Top 5']);
    expect(window.location.search).toBe('?subset=dev2000&metric=both_hit%405');
    expect(screen.getByRole('table').querySelector('caption')?.textContent).toContain('both-hit@5');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Metric' }), 'mrr');
    expect(pressed()).toEqual(['Top 5']);
  });

  it('the charts give their values as text, for the picked question type', async () => {
    mockFetch(() => json(latestRuns));
    renderDashboard();
    const charts = await screen.findByTestId('eval-charts');
    // Fixture values of dense:bge at both_hit@10: overall 0.7, bridge 0.65, comparison 0.9.
    expect(charts.textContent).toContain('top 10 70.0%');
    expect(charts.textContent).toContain('65.0%');
    expect(charts.textContent).toContain('90.0%');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Bridge' }));
    expect(charts.textContent).toContain('top 10 65.0%');
  });

  it('claims a winner only when the stored runs show one at every cutoff', async () => {
    mockFetch(() => json(latestRuns));
    renderDashboard();
    await screen.findByRole('table');
    // The fixture does not hold every cutoff, so there is nothing to claim.
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      'Compare the search methods',
    );
  });

  it('says that meaning wins when it leads at every cutoff, without a claim about speed', async () => {
    const items = latestRuns.items.map((r) => {
      const v = r.metrics.overall?.['both_hit@10'] ?? 0;
      const all = { 'both_hit@2': v - 0.02, 'both_hit@5': v - 0.01, 'both_hit@20': v + 0.01 };
      return { ...r, metrics: { ...r.metrics, overall: { ...r.metrics.overall, ...all } } };
    });
    mockFetch(() => json({ items }));
    renderDashboard();
    const h1 = await screen.findByRole('heading', { level: 1, name: 'Search by meaning wins' });
    expect(h1.parentElement?.textContent).toContain('at every cutoff.');
    expect(document.body.textContent).not.toContain('fastest');
    // The times leave out the question vector, and the chart itself has to say so.
    const speed = screen.getByRole('region', { name: 'Quality against speed' });
    expect(speed.textContent).toContain('these times leave out');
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
