/** @vitest-environment jsdom */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import { QID, questionDetail, searchDense, searchFts, searchHybrid } from '@/test/fixtures';
import { calls, json, mockFetch } from '@/test/mock-fetch';
import { SearchApp } from './SearchApp';

beforeEach(() => window.history.replaceState(null, '', '/'));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const bodyOf = (fn: ReturnType<typeof mockFetch>, i: number) =>
  JSON.parse(String(fn.mock.calls[i][1]?.body)) as Record<string, unknown>;

async function ask(text: string) {
  const user = userEvent.setup();
  await user.type(screen.getByRole('textbox', { name: 'Question' }), text);
  await user.click(screen.getByRole('button', { name: 'Search' }));
  return user;
}

describe('SearchApp', () => {
  it('defaults to dense; live configs enabled, offline-only configs disabled', () => {
    render(<SearchApp />);
    const select = screen.getByRole('combobox', { name: /Retrieval/ }) as HTMLSelectElement;
    expect(select.value).toBe('dense');
    const options = within(select).getAllByRole('option') as HTMLOptionElement[];
    const state = Object.fromEntries(options.map((o) => [o.value, o.disabled]));
    expect(state).toEqual({
      dense: false,
      hybrid: false,
      fts: false,
      hybrid_rerank: true,
      'dense:granite': true,
    });
    expect(
      screen.getByRole('option', { name: /Hybrid \+ reranker: evaluated offline only/ }),
    ).toBeTruthy();
  });

  it('searches with the selected config and shows the per-stage timings of hybrid', async () => {
    const fetch = mockFetch(() => json(searchHybrid));
    render(<SearchApp />);
    await userEvent
      .setup()
      .selectOptions(screen.getByRole('combobox', { name: /Retrieval/ }), 'hybrid');
    await ask('Who directed Alien Resurrection?');
    const timings = await screen.findByTestId('timings');
    const stages = within(timings)
      .getAllByRole('term')
      .map((t) => t.textContent);
    expect(stages).toEqual([
      'Query embedding',
      'Full-text search',
      'Vector search',
      'RRF fusion',
      'Total',
    ]);
    expect(within(timings).getByText('34 ms')).toBeTruthy();
    expect(within(timings).getByText('0.2 ms')).toBeTruthy();
    expect(bodyOf(fetch, 0)).toEqual({
      question: 'Who directed Alien Resurrection?',
      config: 'hybrid',
      k: 10,
    });
    expect(screen.getByTestId('score-note').textContent).toContain('RRF score');
  });

  it('dense shows embed + vector stages only and labels scores as cosine', async () => {
    mockFetch(() => json(searchDense));
    render(<SearchApp />);
    await ask('Who directed Alien?');
    const timings = await screen.findByTestId('timings');
    expect(
      [...timings.querySelectorAll('[data-stage]')].map((e) => e.getAttribute('data-stage')),
    ).toEqual(['embed', 'dense', 'total']);
    expect(screen.getByTestId('score-note').textContent).toContain('cosine');
    expect(screen.getAllByTestId('result')).toHaveLength(3);
  });

  it('503 busy (model loading) shows the wait and a Retry button that re-sends', async () => {
    let n = 0;
    const fetch = mockFetch(() =>
      n++ === 0
        ? json({ code: 'busy', message: 'Retrieval is busy, retry shortly.' }, 503, {
            'retry-after': '5',
          })
        : json(searchDense),
    );
    render(<SearchApp />);
    const user = await ask('Who directed Alien?');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('still loading');
    expect(alert.textContent).toContain('Retry in 5 s.');
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    await screen.findByTestId('timings');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(calls(fetch)).toEqual([
      ['POST', '/api/search'],
      ['POST', '/api/search'],
    ]);
  });

  it('422 config_offline_only is explained, without a retry button', async () => {
    mockFetch(() => json({ code: 'config_offline_only', message: 'x' }, 422));
    render(<SearchApp />);
    await ask('Who directed Alien?');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('evaluated offline only');
    expect(within(alert).queryByRole('button')).toBeNull();
  });

  it('a deep link loads the question with the linked config and marks gold paragraphs', async () => {
    window.history.replaceState(null, '', `/search?qid=${QID}&config=fts`);
    const fetch = mockFetch((url) =>
      url.pathname === `/api/questions/${QID}` ? json(questionDetail) : json(searchFts),
    );
    render(<SearchApp initialConfig="fts" />);
    expect(await screen.findByTestId('meta')).toHaveProperty(
      'textContent',
      expect.stringContaining('gold found: 1/2'),
    );
    expect(bodyOf(fetch, 1)).toEqual({
      question: questionDetail.text,
      config: 'fts',
      k: 10,
      questionId: QID,
    });
    expect(screen.getByTestId('missing-gold').textContent).toContain('Delmer Daves');
    expect(window.location.search).toBe(`?qid=${QID}&config=fts`);
  });

  it('a deep link keeps its k in the URL and sends it (k 2 is offered)', async () => {
    window.history.replaceState(null, '', `/search?qid=${QID}&config=fts&k=2`);
    const fetch = mockFetch((url) =>
      url.pathname === `/api/questions/${QID}` ? json(questionDetail) : json(searchFts),
    );
    render(<SearchApp initialConfig="fts" initialK={2} />);
    await screen.findByTestId('meta');
    expect(bodyOf(fetch, 1).k).toBe(2);
    expect(window.location.search).toBe(`?qid=${QID}&config=fts&k=2`);
    const k = screen.getByRole('combobox', { name: 'k' }) as HTMLSelectElement;
    expect(k.value).toBe('2');
    expect([...k.options].map((o) => o.value)).toEqual(['1', '2', '5', '10', '20']);
    await userEvent.setup().selectOptions(k, '5');
    await waitFor(() => expect(bodyOf(fetch, 2).k).toBe(5));
    expect(window.location.search).toBe(`?qid=${QID}&config=fts&k=5`);
  });

  it('a k outside the offered options (from a link) is still shown and used', () => {
    render(<SearchApp initialK={7} />);
    const k = screen.getByRole('combobox', { name: 'k' }) as HTMLSelectElement;
    expect(k.value).toBe('7');
  });

  it('changing the config re-runs the current question', async () => {
    const fetch = mockFetch((_url, init) => {
      const cfg = JSON.parse(String(init?.body)).config;
      return json(cfg === 'fts' ? searchFts : searchDense);
    });
    render(<SearchApp />);
    const user = await ask('Who directed Alien?');
    await screen.findByTestId('timings');
    await user.selectOptions(screen.getByRole('combobox', { name: /Retrieval/ }), 'fts');
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(bodyOf(fetch, 1).config).toBe('fts');
    await waitFor(() =>
      expect(screen.getByTestId('score-note').textContent).toContain('ts_rank_cd'),
    );
    // Free text never lands in the URL (PRIV-2).
    expect(window.location.search).toBe('?config=fts');
  });
});

describe('SearchApp: the verdict', () => {
  const deepLink = () => window.history.replaceState(null, '', `/search?qid=${QID}&config=fts`);
  const picked = () => screen.findByTestId('picked');
  const heading = (el: HTMLElement) => within(el).getByRole('heading').textContent;
  const needed = (el: HTMLElement) =>
    within(el)
      .getAllByRole('listitem')
      .map((li) => [...li.querySelectorAll('span')].map((s) => s.textContent));
  /** Question lookups answer; searches answer from `respond`, called with the request body. */
  const serve = (respond: (body: Record<string, unknown>) => Response | Promise<Response>) =>
    mockFetch((url, init) =>
      url.pathname === '/api/search'
        ? respond(JSON.parse(String(init?.body)) as Record<string, unknown>)
        : url.pathname === '/api/questions'
          ? json({ items: [{ id: QID, text: questionDetail.text, type: 'comparison' }] })
          : json(questionDetail),
    );

  it.each([
    [searchFts, 'Found one of two', ['not found', '#2']],
    [searchDense, 'Found both', ['#1', '#2']],
    [{ ...searchDense, results: [] }, 'Found neither', ['not found', 'not found']],
  ])('case %#: "%s" title and the rank of each needed passage', async (res, title, ranks) => {
    deepLink();
    serve(() => json(res));
    render(<SearchApp initialConfig="fts" />);
    await waitFor(async () => expect(heading(await picked())).toBe(title));
    expect(needed(await picked())).toEqual([
      ['Delmer Daves', ranks[0]],
      ['Jean-Pierre Jeunet', ranks[1]],
    ]);
  });

  it('gives no verdict on a new question from the results of the previous one', async () => {
    let release: (r: Response) => void = () => undefined;
    serve((body) =>
      body.questionId ? new Promise<Response>((r) => (release = r)) : json(searchHybrid),
    );
    render(<SearchApp />);
    const user = await ask('Who directed Alien Resurrection?');
    await screen.findByTestId('meta');
    await user.click(screen.getByRole('button', { name: 'Random HotpotQA question' }));
    expect(heading(await picked())).toBe('Needed passages');
    expect(needed(await picked())).toEqual([['Delmer Daves'], ['Jean-Pierre Jeunet']]);
    expect(screen.queryByTestId('missing-gold')).toBeNull();
    release(json(searchFts));
    await waitFor(async () => expect(heading(await picked())).toBe('Found one of two'));
  });

  it('gives no verdict when the picked text comes back after searching another one', async () => {
    deepLink();
    serve(() => json(searchDense));
    render(<SearchApp />);
    await waitFor(async () => expect(heading(await picked())).toBe('Found both'));
    const user = userEvent.setup();
    const box = screen.getByRole('textbox', { name: 'Question' });
    await user.type(box, 'x');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(screen.getByTestId('meta').textContent).not.toContain('gold'));
    await user.type(box, '{Backspace}');
    expect(heading(await picked())).toBe('Needed passages');
    expect(screen.getByTestId('meta').textContent).not.toContain('gold found');
  });
});
