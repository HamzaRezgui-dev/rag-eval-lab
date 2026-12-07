/** @vitest-environment jsdom */
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RESULTS_FILTERS } from '@/lib/params';
import type { RunDetail, RunResultItem } from '@/lib/types';
import { RUN_DENSE, resultsPage, runDenseDetail } from '@/test/fixtures';
import { json, mockFetch } from '@/test/mock-fetch';
import { FailureExplorer } from './FailureExplorer';

/**
 * Failure explorer edges (M3 test pass): a gold rank exactly at k, just past k, beyond
 * the retrieval depth with and without a recorded depth; and every count shown (nFound,
 * the per-type summary, k) is the API's, not recomputed from the ranks.
 */
beforeEach(() => window.history.replaceState(null, '', `/eval/runs/${RUN_DENSE}`));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const base = resultsPage.items[0];

function item(ranks: (number | null)[], nFound: number): RunResultItem {
  return {
    ...base,
    gold: ranks.map((rank, i) => ({ chunkId: 100 + i, title: `Gold ${i}`, rank })),
    ranked: [],
    nFound,
  };
}

async function show(it: RunResultItem, k = 10, run: RunDetail = runDenseDetail) {
  mockFetch((url) =>
    url.pathname.endsWith('/results')
      ? json({ ...resultsPage, k, items: [it], total: 1 })
      : json(run),
  );
  render(<FailureExplorer runId={RUN_DENSE} initial={{ ...DEFAULT_RESULTS_FILTERS, k }} />);
  const [card] = await screen.findAllByTestId('question-card');
  await screen.findByTestId('run-head');
  return card;
}

const notes = (card: HTMLElement) =>
  within(card)
    .getAllByTestId('gold-rank')
    .map((e) => [e.textContent, e.closest('li')?.className]);

describe('FailureExplorer gold ranks', () => {
  it('rank exactly k is inside; k + 1 is outside', async () => {
    const card = await show(item([10, 11], 1));
    expect(notes(card)).toEqual([
      ['rank 10', 'hit'],
      ['rank 11, outside the top 10', 'miss'],
    ]);
  });

  it('the same ranks read differently at another cutoff', async () => {
    const card = await show(item([10, 11], 0), 5);
    expect(notes(card)).toEqual([
      ['rank 10, outside the top 5', 'miss'],
      ['rank 11, outside the top 5', 'miss'],
    ]);
  });

  it('a gold paragraph not in the top 100 says so, using the run depth', async () => {
    const card = await show(item([null, null], 0));
    expect(notes(card)).toEqual([
      ['not in the top 100', 'miss'],
      ['not in the top 100', 'miss'],
    ]);
  });

  it('without a recorded depth it says "not retrieved" rather than inventing one', async () => {
    const metrics = { ...runDenseDetail.metrics };
    delete (metrics as Record<string, unknown>).depth;
    const card = await show(item([null, 3], 1), 10, { ...runDenseDetail, metrics });
    expect(notes(card)[0][0]).toBe('not retrieved');
  });

  it('the ranked table stops at k: rank k shown, rank k + 1 not', async () => {
    const it = {
      ...item([10, 11], 1),
      ranked: [10, 11].map((rank) => ({
        rank,
        chunkId: 100 + rank - 10,
        score: 0.5,
        title: `Gold ${rank - 10}`,
        isGold: true,
      })),
    };
    const card = await show(it);
    const body = within(within(card).getByRole('table')).getAllByRole('row').slice(1);
    expect(body.map((r) => r.children[0].textContent)).toEqual(['10']);
  });
});

describe('FailureExplorer shows the API counts, never recomputed', () => {
  it('nFound comes from the API even when the ranks would say otherwise', async () => {
    // ranks [1, 2] at k 10 would be 2 of 2; the API says 1 (deliberately inconsistent)
    const card = await show(item([1, 2], 1));
    expect(within(card).getByText('1 of 2 gold in the top 10')).toBeTruthy();
  });

  it('the summary header uses the k of the response, and its numbers as sent', async () => {
    mockFetch((url) =>
      url.pathname.endsWith('/results')
        ? json({
            ...resultsPage,
            k: 20,
            summary: [{ type: 'bridge', n: 7, foundAll: 1, missedOne: 2, missedBoth: 3 }],
          })
        : json(runDenseDetail),
    );
    render(<FailureExplorer runId={RUN_DENSE} initial={DEFAULT_RESULTS_FILTERS} />);
    const summary = await screen.findByTestId('missed-summary');
    expect(summary.querySelector('caption')?.textContent).toContain('top 20');
    // 1 + 2 + 3 != 7: shown as sent, not "fixed"
    expect(within(summary).getAllByRole('row')[1].textContent).toBe('bridge7123');
  });
});
