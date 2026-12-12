/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AskEvent } from '@/lib/ask';
import {
  accepted,
  doneAnswered,
  errorEvent,
  fakeSse,
  generating,
  queued,
  retrieval,
} from '@/test/ask-fixtures';
import { mockFetch } from '@/test/mock-fetch';
import { askReducer, initialAskState, useAsk, type AskState } from './useAsk';

afterEach(() => vi.unstubAllGlobals());

const BODY = { question: 'Were both directors?', config: 'dense' as const, k: 3 };

function play(events: AskEvent[], from: AskState = initialAskState): AskState {
  return events.reduce(
    (s, event) => askReducer(s, { type: 'event', event }),
    askReducer(from, { type: 'start', body: BODY }),
  );
}

describe('askReducer', () => {
  it('walks accepted -> retrieval -> queued -> generating -> tokens -> done', () => {
    let s = play([{ type: 'accepted', data: accepted }]);
    expect(s.phase).toBe('retrieving');
    s = askReducer(s, { type: 'event', event: { type: 'retrieval', data: retrieval } });
    expect(s.phase).toBe('retrieved');
    expect(s.results).toHaveLength(3);
    s = askReducer(s, { type: 'event', event: { type: 'queued', data: queued } });
    expect(s.queue).toEqual(queued);
    s = askReducer(s, { type: 'event', event: { type: 'generating', data: generating } });
    expect(s).toMatchObject({ phase: 'generating', queue: null, truncated: [13] });
    s = askReducer(s, { type: 'event', event: { type: 'token', data: { delta: 'ye' } } });
    s = askReducer(s, { type: 'event', event: { type: 'token', data: { delta: 's' } } });
    expect(s.partial).toBe('yes');
    s = askReducer(s, { type: 'event', event: { type: 'done', data: doneAnswered } });
    expect(s).toMatchObject({ phase: 'done', partial: 'yes', done: doneAnswered });
  });

  it('done.answer replaces the streamed text (the api validated it)', () => {
    const s = play([
      { type: 'generating', data: generating },
      { type: 'token', data: { delta: '{"answer": "ye' } },
      { type: 'done', data: { ...doneAnswered, answer: 'yes' } },
    ]);
    expect(s.partial).toBe('yes');
  });

  it('an error drops the text streamed so far (e.g. invalid_output)', () => {
    const s = play([
      { type: 'generating', data: generating },
      { type: 'token', data: { delta: 'half an answ' } },
      { type: 'error', data: errorEvent('invalid_output') },
    ]);
    expect(s).toMatchObject({ phase: 'error', partial: '' });
    expect(s.problem).toEqual({ code: 'invalid_output', status: 200, retryAfterS: null });
  });

  it('events after the end, or after a cancel, change nothing', () => {
    const done = play([{ type: 'done', data: doneAnswered }]);
    const late = askReducer(done, {
      type: 'event',
      event: { type: 'token', data: { delta: 'x' } },
    });
    expect(late).toBe(done);
    const cancelled = askReducer(play([{ type: 'accepted', data: accepted }]), {
      type: 'cancelled',
    });
    expect(cancelled.phase).toBe('cancelled');
    expect(
      askReducer(cancelled, { type: 'event', event: { type: 'done', data: doneAnswered } }),
    ).toBe(cancelled);
  });

  it('a new ask starts from a clean state', () => {
    const s = askReducer(play([{ type: 'done', data: doneAnswered }]), {
      type: 'start',
      body: BODY,
    });
    expect(s).toEqual({ ...initialAskState, phase: 'connecting', body: BODY });
  });
});

describe('useAsk', () => {
  function setup() {
    const streams: ReturnType<typeof fakeSse>[] = [];
    const signals: AbortSignal[] = [];
    const fn = mockFetch((_url, init) => {
      const s = fakeSse(init?.signal);
      streams.push(s);
      if (init?.signal) signals.push(init.signal);
      return s.response();
    });
    const hook = renderHook(() => useAsk());
    return { fn, streams, signals, hook };
  }

  it('is busy until the terminal event, then idle with the answer', async () => {
    const { streams, hook } = setup();
    act(() => void hook.result.current.ask(BODY));
    expect(hook.result.current.busy).toBe(true);
    await waitFor(() => expect(streams).toHaveLength(1));
    act(() => {
      streams[0].send('accepted', accepted);
      streams[0].send('retrieval', retrieval);
      streams[0].send('generating', generating);
      streams[0].send('token', { delta: 'yes' });
    });
    await waitFor(() => expect(hook.result.current.state.partial).toBe('yes'));
    expect(hook.result.current.busy).toBe(true);
    act(() => streams[0].send('done', doneAnswered));
    await waitFor(() => expect(hook.result.current.state.phase).toBe('done'));
    expect(hook.result.current.busy).toBe(false);
  });

  it('cancel aborts the fetch and ignores anything the stream still sends', async () => {
    const { streams, signals, hook } = setup();
    act(() => void hook.result.current.ask(BODY));
    await waitFor(() => expect(streams).toHaveLength(1));
    act(() => streams[0].send('accepted', accepted));
    await waitFor(() => expect(hook.result.current.state.phase).toBe('retrieving'));
    act(() => hook.result.current.cancel());
    expect(signals[0].aborted).toBe(true);
    expect(hook.result.current.state.phase).toBe('cancelled');
    expect(hook.result.current.busy).toBe(false);
    expect(streams[0].open).toBe(false);
  });

  it('a second ask aborts the first; the first one cannot overwrite the second', async () => {
    const { streams, signals, hook } = setup();
    act(() => void hook.result.current.ask(BODY));
    await waitFor(() => expect(streams).toHaveLength(1));
    act(() => void hook.result.current.ask({ ...BODY, question: 'Second question?' }));
    await waitFor(() => expect(streams).toHaveLength(2));
    expect(signals[0].aborted).toBe(true);
    act(() => streams[1].send('accepted', accepted));
    await waitFor(() => expect(hook.result.current.state.phase).toBe('retrieving'));
    expect(hook.result.current.state.body?.question).toBe('Second question?');
  });

  it('unmount aborts the ask in flight', async () => {
    const { streams, signals, hook } = setup();
    act(() => void hook.result.current.ask(BODY));
    await waitFor(() => expect(streams).toHaveLength(1));
    hook.unmount();
    expect(signals[0].aborted).toBe(true);
  });

  it('a stream that closes early ends in an error state, not a hang', async () => {
    const { streams, hook } = setup();
    act(() => void hook.result.current.ask(BODY));
    await waitFor(() => expect(streams).toHaveLength(1));
    act(() => {
      streams[0].send('accepted', accepted);
      streams[0].close();
    });
    await waitFor(() => expect(hook.result.current.state.phase).toBe('error'));
    expect(hook.result.current.state.problem?.code).toBe('stream_ended');
  });
});
