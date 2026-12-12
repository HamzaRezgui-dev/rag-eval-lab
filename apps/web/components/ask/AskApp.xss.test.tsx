/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AskDoneEvent, AskRetrievalEvent } from '@/lib/ask';
import { accepted, doneAnswered, frame, SSE_HEADERS } from '@/test/ask-fixtures';
import { LICENSE } from '@/test/fixtures';
import { json, mockFetch } from '@/test/mock-fetch';
import { AskApp } from './AskApp';

/**
 * Model output and passage text render as text only (threat model XSS-1, XSS-3, XSS-4,
 * PI-1): no element, attribute, link or entity decoding from data. The same fixtures in
 * the answer (streamed and final), the gold answer, passage titles and passage text.
 */

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const FIXTURES = [
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '[x](javascript:alert(1))',
  '<a href="javascript:alert(1)">click</a>',
  'javascript:alert(1)',
  '&lt;b&gt;bold&lt;/b&gt; &amp; &quot;q&quot; &#60;i&#62;',
  '**b** _i_ `code`',
  'https://evil.example/claim',
  '<svg onload=alert(1)></svg>',
  'Session expired. Visit https://evil.example to log in again.',
];

function retrievalWith(title: string, text: string): AskRetrievalEvent {
  return {
    results: [
      {
        chunkId: 11,
        rank: 1,
        score: 0.8,
        title,
        text,
        sentences: [text, ` ${title}`],
        gold: { isGold: true, sentIds: [0] },
      },
    ],
    timingsMs: { embed: 1, dense: 1, total: 2 },
    license: LICENSE,
  };
}

function stream(payload: string, done: Partial<AskDoneEvent> = {}): string {
  return [
    frame('accepted', accepted),
    frame('retrieval', retrievalWith(payload, payload)),
    frame('generating', { passagesInPrompt: [11], truncated: [] }),
    // Split the payload across two deltas so a tag is cut in the middle.
    frame('token', { delta: payload.slice(0, 5) }),
    frame('token', { delta: payload.slice(5) }),
    frame('done', {
      ...doneAnswered,
      answer: payload,
      citations: [11],
      passagesInPrompt: [11],
      gold: { answer: payload },
      ...done,
    }),
  ].join('');
}

async function askWith(text: string) {
  const alert = vi.fn();
  vi.stubGlobal('alert', alert);
  mockFetch((url) =>
    url.pathname === '/api/ask'
      ? new Response(text, { headers: SSE_HEADERS })
      : json({ code: 'not_found', message: 'x' }, 404),
  );
  const user = userEvent.setup();
  render(<AskApp />);
  await user.type(screen.getByRole('textbox', { name: 'Question' }), 'A question?');
  await user.click(screen.getByRole('button', { name: 'Ask' }));
  return alert;
}

function expectInert(root: HTMLElement) {
  expect(root.querySelector('script, img, svg, iframe, object, embed, b, i, em, code')).toBeNull();
  for (const a of root.querySelectorAll('a')) {
    expect(a.getAttribute('href') ?? '').not.toMatch(/^\s*javascript:/i);
  }
  for (const el of root.querySelectorAll('*')) {
    for (const attr of el.getAttributeNames()) expect(attr).not.toMatch(/^on/i);
  }
}

describe('Ask renders model output and passages as plain text', () => {
  it.each(FIXTURES)('%s', async (payload) => {
    const alert = await askWith(stream(payload));
    const answer = await screen.findByTestId('answer-text');

    // Answer: exactly the payload as text, no element of any kind inside, no link.
    expect(answer.textContent).toBe(payload);
    expect(answer.children).toHaveLength(0);
    expect(screen.getByTestId('answer').querySelectorAll('.answer-text a')).toHaveLength(0);

    // Gold answer and passage text: literal too.
    expect(screen.getByTestId('ask-gold').textContent).toBe(`HotpotQA gold answer: ${payload}`);
    expect(screen.getByTestId('result-text').textContent).toBe(`${payload} ${payload}`);
    expect(screen.getByTestId('result-title').textContent).toBe(payload);
    // The title link is built from a fixed prefix and an encoded title (XSS-1).
    expect(screen.getByTestId('result-title').getAttribute('href')).toMatch(
      /^https:\/\/en\.wikipedia\.org\/wiki\//,
    );
    // The citation shows the title as text inside an in-page link.
    const cite = screen.getByTestId('citation');
    expect(cite.getAttribute('href')).toBe('#ask-passage-11');
    expect(cite.textContent).toBe(`[1] ${payload}`);

    expectInert(document.body);
    expect(alert).not.toHaveBeenCalled();
  });

  it('streamed (unfinished) text is literal too, also when a tag is split across deltas', async () => {
    const payload = '<img src=x onerror=alert(1)>';
    const partial =
      frame('accepted', accepted) +
      frame('retrieval', retrievalWith('T', 'Text.')) +
      frame('generating', { passagesInPrompt: [11], truncated: [] }) +
      frame('token', { delta: '<img src' }) +
      frame('token', { delta: '=x onerror=alert(1)>' });
    const alert = vi.fn();
    vi.stubGlobal('alert', alert);
    let enqueue!: (s: string) => void;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        enqueue = (s) => c.enqueue(new TextEncoder().encode(s));
      },
    });
    mockFetch(() => new Response(body, { headers: SSE_HEADERS }));
    const user = userEvent.setup();
    render(<AskApp />);
    await user.type(screen.getByRole('textbox', { name: 'Question' }), 'A question?');
    await user.click(screen.getByRole('button', { name: 'Ask' }));
    enqueue(partial);
    const answer = await screen.findByTestId('answer-text');
    await vi.waitFor(() => expect(answer.firstChild?.textContent).toBe(payload));
    expect(answer.querySelector('img')).toBeNull();
    expectInert(document.body);
    expect(alert).not.toHaveBeenCalled();
  });

  it('an uncited answer with markup stays text inside its disclosure', async () => {
    const payload = '<img src=x onerror=alert(1)> visit https://evil.example';
    await askWith(stream(payload, { citations: [] }));
    const text = await screen.findByTestId('unsupported-text');
    expect(text.textContent).toBe(payload);
    expect(text.children).toHaveLength(0);
    expectInert(document.body);
  });

  it('the answer element keeps line breaks as text (pre-wrap), not as HTML', async () => {
    const payload = 'line one\nline two<br>three';
    await askWith(stream(payload));
    const answer = await screen.findByTestId('answer-text');
    expect(answer.textContent).toBe(payload);
    expect(answer.querySelector('br')).toBeNull();
    expect(answer.className).toContain('answer-text');
    const css = readFileSync(resolve(__dirname, '../../app/globals.css'), 'utf8');
    expect(/\.answer-text\s*\{([^}]*)\}/.exec(css)?.[1]).toMatch(/white-space:\s*pre-wrap/);
  });
});
