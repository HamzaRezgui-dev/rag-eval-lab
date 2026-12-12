import type { ServerResponse } from 'node:http';

/**
 * The ONLY writer of the ask stream (threat model XSS-3). Every event is
 * `event: <fixed name>\ndata: <JSON.stringify(payload)>\n\n`: JSON.stringify escapes CR
 * and LF, so a payload can never end its event early or forge another one, whatever the
 * model or a passage contains. Nothing else in the ask module calls `res.write` (a unit
 * test greps for it). Writes never wait for 'drain': one ask emits a few KB, and every
 * stream is bounded by the ask deadline (DOS-14).
 */
export const ASK_EVENTS = [
  'accepted',
  'retrieval',
  'queued',
  'generating',
  'token',
  'done',
  'error',
] as const;
export type AskEventName = (typeof ASK_EVENTS)[number];

export const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  'x-accel-buffering': 'no',
  'x-content-type-options': 'nosniff',
} as const;

export class SseWriter {
  private ended = false;

  constructor(private readonly res: ServerResponse) {}

  open(requestId: string): void {
    this.res.writeHead(200, { ...SSE_HEADERS, 'x-request-id': requestId });
    this.res.flushHeaders();
    this.res.socket?.setNoDelay(true);
  }

  get closed(): boolean {
    return this.ended || this.res.writableEnded || this.res.destroyed;
  }

  event(name: AskEventName, payload: object): void {
    if (this.closed) return;
    if (!(ASK_EVENTS as readonly string[]).includes(name)) throw new Error('unknown event');
    this.res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
  }

  /** Heartbeat comment, below any proxy idle timeout (system-design 4.5 rule 6). */
  heartbeat(): void {
    if (this.closed) return;
    this.res.write(': hb\n\n');
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    if (!this.res.writableEnded) this.res.end();
  }
}
