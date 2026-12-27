/** @vitest-environment jsdom */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RESULTS_FILTERS } from '@/lib/params';
import {
  QID,
  RUN_DENSE,
  RUN_RERANK,
  resultsPage,
  runDenseDetail,
  runRerankDetail,
} from '@/test/fixtures';
import { calls, json, mockFetch } from '@/test/mock-fetch';
import { FailureExplorer } from './FailureExplorer';

beforeEach(() => window.history.replaceState(null, '', `/eval/runs/${RUN_DENSE}`));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const api = (run = runDenseDetail) =>
  mockFetch((url) => (url.pathname.endsWith('/results') ? json(resultsPage) : json(run)));

describe('FailureExplorer', () => {
  it('lands on "missed one gold paragraph" at k 10 and loads run + results', async () => {
    const fetch = api();
    render(<FailureExplorer runId={RUN_DENSE} initial={DEFAULT_RESULTS_FILTERS} />);
    await screen.findAllByTestId('question-card');
    expect(calls(fetch)).toEqual(
      expect.arrayContaining([
        ['GET', `/api/runs/${RUN_DENSE}`],
        ['GET', `/api/runs/${RUN_DENSE}/results?missed=one&k=10&page=1&pageSize=10`],
      ]),
    );
    expect((screen.getByRole('combobox', { name: 'Show' }) as HTMLSelectElement).value).toBe('one');
    expect(screen.getByTestId('results-count').textContent).toBe(
      '25 matching questions, page 1 of 3.',
    );
  });

  it('shows gold vs ranked with gold ranks, inside and outside k', async () => {
    api();
    render(<FailureExplorer runId={RUN_DENSE} initial={DEFAULT_RESULTS_FILTERS} />);
    const [first, second] = await screen.findAllByTestId('question-card');
    expect(within(first).getByRole('heading', { level: 3 }).textContent).toBe(
      'Were Delmer Daves and Jean-Pierre Jeunet both film directors?',
    );
    expect(
      within(first)
        .getAllByTestId('gold-rank')
        .map((e) => e.textContent),
    ).toEqual(['rank 1', 'rank 37, outside the top 10']);
    expect(within(first).getByText('1 of 2 gold in the top 10')).toBeTruthy();
    // Ranked list cut at k: rank 11 is not shown; gold rows are marked in text, not only color.
    const ranked = within(first).getByRole('table');
    const body = within(ranked).getAllByRole('row').slice(1);
    expect(body).toHaveLength(2);
    expect(body[0].textContent).toContain('gold');
    expect(
      within(ranked)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Rank', 'Paragraph', 'cosine']);
    // Null rank beyond the retrieval depth, null title falls back to the paragraph id.
    expect(within(second).getAllByTestId('gold-rank')[1].textContent).toBe('not in the top 100');
    expect(within(second).getByText('paragraph 22')).toBeTruthy();
  });

  it("links each question to the search page with the run's live config", async () => {
    api();
    render(<FailureExplorer runId={RUN_DENSE} initial={DEFAULT_RESULTS_FILTERS} />);
    const [first] = await screen.findAllByTestId('open-in-search');
    // dense is the default config, so no config parameter is needed.
    expect(first.getAttribute('href')).toBe(`/search?qid=${QID}`);
  });

  it('offline-only runs link to the default live config and say why', async () => {
    mockFetch((url) =>
      url.pathname.endsWith('/results')
        ? json({ ...resultsPage, runId: RUN_RERANK })
        : json(runRerankDetail),
    );
    render(<FailureExplorer runId={RUN_RERANK} initial={{ ...DEFAULT_RESULTS_FILTERS, k: 5 }} />);
    const [first] = await screen.findAllByTestId('open-in-search');
    expect(first.getAttribute('href')).toBe(`/search?qid=${QID}&k=5`);
    expect(screen.getByTestId('offline-badge')).toBeTruthy();
    expect(screen.getByText(/Evaluated offline only/)).toBeTruthy();
    expect(screen.getAllByRole('columnheader', { name: 'reranker score' }).length).toBeGreaterThan(
      0,
    );
  });

  it.each([1, 2, 7, 20])('carries k %i into the search link', async (k) => {
    mockFetch((url) =>
      url.pathname.endsWith('/results') ? json({ ...resultsPage, k }) : json(runDenseDetail),
    );
    render(<FailureExplorer runId={RUN_DENSE} initial={{ ...DEFAULT_RESULTS_FILTERS, k }} />);
    const [first] = await screen.findAllByTestId('open-in-search');
    expect(first.getAttribute('href')).toBe(`/search?qid=${QID}&k=${k}`);
  });

  it('filters by type, missed and k, resetting to page 1 and updating the URL', async () => {
    const fetch = api();
    render(<FailureExplorer runId={RUN_DENSE} initial={{ ...DEFAULT_RESULTS_FILTERS, page: 2 }} />);
    await screen.findAllByTestId('question-card');
    const user = userEvent.setup();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Type' }), 'bridge');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Show' }), 'both');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Cutoff k' }), '5');
    await waitFor(() =>
      expect(calls(fetch).at(-1)).toEqual([
        'GET',
        `/api/runs/${RUN_DENSE}/results?type=bridge&missed=both&k=5&page=1&pageSize=10`,
      ]),
    );
    expect(window.location.search).toBe('?type=bridge&missed=both&k=5');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Show' }), '');
    await waitFor(() => expect(calls(fetch).at(-1)?.[1]).not.toContain('missed='));
    expect(window.location.search).toBe('?type=bridge&missed=all&k=5');
  });

  it('a run on full has no search links and says why: Search serves another corpus', async () => {
    api({ ...runDenseDetail, subset: 'full' });
    render(<FailureExplorer runId={RUN_DENSE} initial={DEFAULT_RESULTS_FILTERS} />);
    await screen.findAllByTestId('question-card');
    expect((await screen.findByTestId('runs-only-note')).textContent).toContain('dev2000');
    expect(screen.queryByTestId('open-in-search')).toBeNull();
  });

  it('says where a long list stops (the api serves 500 pages)', async () => {
    mockFetch((url) =>
      json(
        url.pathname.endsWith('/results')
          ? { ...resultsPage, total: 7405, page: 500 }
          : runDenseDetail,
      ),
    );
    render(
      <FailureExplorer runId={RUN_DENSE} initial={{ ...DEFAULT_RESULTS_FILTERS, page: 500 }} />,
    );
    const nav = await screen.findByRole('navigation', { name: 'Pages' });
    expect(nav.textContent).toContain('Page 500 of 741 (the list stops at page 500)');
    expect((within(nav).getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('pages with Next and Previous', async () => {
    const fetch = api();
    render(<FailureExplorer runId={RUN_DENSE} initial={DEFAULT_RESULTS_FILTERS} />);
    await screen.findAllByTestId('question-card');
    const nav = screen.getByRole('navigation', { name: 'Pages' });
    expect(
      (within(nav).getByRole('button', { name: 'Previous' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await userEvent.setup().click(within(nav).getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(calls(fetch).at(-1)?.[1]).toContain('page=2'));
  });

  it('shows the per-type summary from the API and the HotpotQA license', async () => {
    api();
    render(<FailureExplorer runId={RUN_DENSE} initial={DEFAULT_RESULTS_FILTERS} />);
    const summary = await screen.findByTestId('missed-summary');
    expect(within(summary).getAllByRole('row')[1].textContent).toBe('bridge1600110045050');
    expect(screen.getByTestId('results-license').textContent).toContain('CC BY-SA 4.0');
    expect(screen.getByTestId('results-license').textContent).toContain(
      'HotpotQA (Yang et al., 2018)',
    );
    const metrics = await screen.findByTestId('run-metrics');
    expect(
      within(metrics)
        .getAllByRole('rowheader')
        .map((h) => h.textContent),
    ).toEqual(['both-hit@10', 'recall@10', 'hit@10', 'MRR', 'nDCG@10']);
  });

  it('an empty filter result has its own message', async () => {
    mockFetch((url) =>
      url.pathname.endsWith('/results')
        ? json({ ...resultsPage, items: [], total: 0 })
        : json(runDenseDetail),
    );
    render(<FailureExplorer runId={RUN_DENSE} initial={DEFAULT_RESULTS_FILTERS} />);
    expect((await screen.findByTestId('results-empty')).textContent).toContain('k = 10');
    expect(screen.queryByRole('navigation', { name: 'Pages' })).toBeNull();
  });
});
