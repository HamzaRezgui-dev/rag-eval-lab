/** @vitest-environment jsdom */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import data from '@/lib/home-examples.json';
import { QUESTION_ID } from '@/lib/params';
import type { LatestRuns, RunSummary } from '@/lib/types';
import { latestRuns } from '@/test/fixtures';
import { calls, json, mockFetch } from '@/test/mock-fetch';
import { HomeExamples } from './HomeExamples';
import { HomeFinding } from './HomeFinding';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('recorded examples (lib/home-examples.json)', () => {
  it.each(data.items.map((i) => [i.label, i] as const))('%s is complete', (_, item) => {
    expect(item.id).toMatch(QUESTION_ID);
    expect(item.passages).toHaveLength(2);
    for (const p of item.passages) {
      expect(p.sentIds.length).toBeGreaterThan(0);
      for (const s of p.sentIds) expect(p.sentences[s]).toBeTruthy();
    }
    const titles = new Set(item.passages.map((p) => p.title));
    for (const m of Object.values(item.methods)) {
      expect(m.results).toHaveLength(10);
      for (const r of m.results) if (r.gold) expect(titles).toContain(r.title);
    }
  });
});

describe('HomeExamples', () => {
  it('shows the question, both passages, the answer and what each method found', () => {
    render(<HomeExamples />);
    const ex = data.items[0];
    expect(screen.getByTestId('example-question').textContent).toBe(ex.question);
    expect(screen.getByTestId('example-answer').textContent).toContain(ex.answer);
    expect(screen.getAllByRole('article')).toHaveLength(2);
    expect(document.querySelectorAll('mark')).toHaveLength(
      ex.passages[0].sentIds.length + ex.passages[1].sentIds.length,
    );
    for (const m of ['dense', 'hybrid', 'fts'] as const) {
      const list = screen.getByTestId(`example-${m}`);
      const gold = ex.methods[m].results.filter((r) => r.gold).length;
      expect(within(list).getAllByRole('listitem')).toHaveLength(10);
      // Said in words too, not by color alone.
      expect(within(list).queryAllByText(/needed passage/)).toHaveLength(gold);
      expect(list.textContent).toContain(['neither', 'one of two', 'both'][gold]);
    }
  });

  it('switches to another example and links to it on the search page', async () => {
    render(<HomeExamples />);
    const ex = data.items[2];
    await userEvent.setup().click(screen.getByRole('button', { name: ex.label }));
    expect(screen.getByTestId('example-question').textContent).toBe(ex.question);
    expect(screen.getByRole('button', { name: ex.label }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(screen.getByRole('link', { name: 'Run this question now' }).getAttribute('href')).toBe(
      `/search?qid=${ex.id}`,
    );
  });
});

/** latestRuns with other both-hit@10 values. Test data, not measurements. */
function withBothHit(values: Record<string, number>): LatestRuns {
  return {
    items: latestRuns.items.map((r: RunSummary) =>
      r.configName in values
        ? {
            ...r,
            metrics: {
              ...r.metrics,
              overall: { ...r.metrics.overall, 'both_hit@10': values[r.configName] },
            },
          }
        : r,
    ),
  };
}

describe('HomeFinding', () => {
  it('shows the stored values and says keyword search hurt when it did', async () => {
    const fetch = mockFetch(() => json(withBothHit({ 'dense:bge': 0.7, hybrid: 0.6, fts: 0.1 })));
    render(<HomeFinding />);
    const section = await screen.findByTestId('finding');
    expect(calls(fetch)).toEqual([['GET', '/api/runs/latest?subset=dev2000']]);
    expect(within(section).getByRole('heading').textContent).toContain('made the results worse');
    expect([...section.querySelectorAll('strong')].map((e) => e.textContent)).toEqual([
      '70.0%',
      '60.0%',
      '10.0%',
    ]);
  });

  it('drops the claim when the stored runs do not support it', async () => {
    mockFetch(() => json(withBothHit({ 'dense:bge': 0.7, hybrid: 0.8, fts: 0.1 })));
    render(<HomeFinding />);
    const section = await screen.findByTestId('finding');
    expect(section.textContent).not.toContain('worse');
    expect(section.textContent).not.toContain('opposite');
  });

  it.each([
    ['no runs are stored', () => json({ items: [] })],
    ['the api fails', () => json({ code: 'db_unavailable', message: 'x' }, 503)],
  ])('is left out when %s', async (_, reply) => {
    const fetch = mockFetch(reply);
    const { container } = render(<HomeFinding />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(container.childElementCount).toBe(0);
  });
});
