'use client';

import { useCallback, useEffect, useReducer, useRef } from 'react';
import {
  problemOf,
  streamAsk,
  type AskBody,
  type AskDoneEvent,
  type AskEvent,
  type AskProblem,
  type AskQueuedEvent,
} from '@/lib/ask';
import type { SearchResult, SearchTimings } from '@/lib/types';

/**
 * State of one ask, driven by the SSE events of POST /api/ask. Pure reducer (unit tested
 * on its own) plus a hook that owns the fetch and its AbortController: only one ask at a
 * time, a new ask or unmount aborts the old one, and events of an aborted ask are dropped.
 */

export type AskPhase =
  | 'idle'
  | 'connecting'
  | 'retrieving'
  | 'retrieved'
  | 'queued'
  | 'generating'
  | 'done'
  | 'error'
  | 'cancelled';

export interface AskState {
  phase: AskPhase;
  body: AskBody | null;
  results: SearchResult[] | null;
  retrievalTimings: SearchTimings | null;
  queue: AskQueuedEvent | null;
  passagesInPrompt: number[] | null;
  truncated: number[];
  /** Concatenated token deltas (plain text), replaced by done.answer at the end. */
  partial: string;
  done: AskDoneEvent | null;
  problem: AskProblem | null;
}

export const initialAskState: AskState = {
  phase: 'idle',
  body: null,
  results: null,
  retrievalTimings: null,
  queue: null,
  passagesInPrompt: null,
  truncated: [],
  partial: '',
  done: null,
  problem: null,
};

export type AskAction =
  | { type: 'start'; body: AskBody }
  | { type: 'event'; event: AskEvent }
  | { type: 'failed'; problem: AskProblem }
  | { type: 'cancelled' };

export const IN_PROGRESS: AskPhase[] = [
  'connecting',
  'retrieving',
  'retrieved',
  'queued',
  'generating',
];

export function askReducer(state: AskState, action: AskAction): AskState {
  switch (action.type) {
    case 'start':
      return { ...initialAskState, phase: 'connecting', body: action.body };
    case 'cancelled':
      return IN_PROGRESS.includes(state.phase) ? { ...state, phase: 'cancelled' } : state;
    case 'failed':
      return { ...state, phase: 'error', problem: action.problem };
    case 'event': {
      if (!IN_PROGRESS.includes(state.phase)) return state;
      const ev = action.event;
      switch (ev.type) {
        case 'accepted':
          return { ...state, phase: 'retrieving' };
        case 'retrieval':
          return {
            ...state,
            phase: 'retrieved',
            results: ev.data.results,
            retrievalTimings: ev.data.timingsMs,
          };
        case 'queued':
          return { ...state, phase: 'queued', queue: ev.data };
        case 'generating':
          return {
            ...state,
            phase: 'generating',
            queue: null,
            passagesInPrompt: ev.data.passagesInPrompt,
            truncated: ev.data.truncated,
          };
        case 'token':
          return { ...state, partial: state.partial + ev.data.delta };
        case 'done':
          return {
            ...state,
            phase: 'done',
            queue: null,
            done: ev.data,
            partial: ev.data.answer,
            passagesInPrompt: ev.data.passagesInPrompt.length
              ? ev.data.passagesInPrompt
              : state.passagesInPrompt,
          };
        case 'error':
          // Text streamed before an error (e.g. invalid_output) is dropped: never shown.
          return {
            ...state,
            phase: 'error',
            queue: null,
            partial: '',
            problem: {
              code: ev.data.code,
              status: 200,
              retryAfterS: typeof ev.data.retryAfterS === 'number' ? ev.data.retryAfterS : null,
            },
          };
      }
    }
  }
  return state;
}

export function useAsk() {
  const [state, dispatch] = useReducer(askReducer, initialAskState);
  const inflight = useRef<AbortController | null>(null);

  const ask = useCallback(async (body: AskBody) => {
    inflight.current?.abort();
    const ctrl = new AbortController();
    inflight.current = ctrl;
    dispatch({ type: 'start', body });
    try {
      await streamAsk(
        body,
        (event) => {
          if (inflight.current === ctrl) dispatch({ type: 'event', event });
        },
        ctrl.signal,
      );
    } catch (err) {
      if (ctrl.signal.aborted || inflight.current !== ctrl) return;
      dispatch({ type: 'failed', problem: problemOf(err) });
    } finally {
      if (inflight.current === ctrl) inflight.current = null;
    }
  }, []);

  /** Aborts the fetch: the proxy forwards the disconnect, api frees the slot. */
  const cancel = useCallback(() => {
    const ctrl = inflight.current;
    if (!ctrl) return;
    inflight.current = null;
    ctrl.abort();
    dispatch({ type: 'cancelled' });
  }, []);

  useEffect(() => () => inflight.current?.abort(), []);

  return { state, ask, cancel, busy: IN_PROGRESS.includes(state.phase) };
}
