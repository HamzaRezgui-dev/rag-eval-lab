/**
 * Incremental server-sent events parser for the /api/ask stream (threat model XSS-3).
 *
 * Follows the HTML "event stream interpretation" rules that matter here: lines end in
 * CRLF, LF or CR (a CR at the end of one chunk may pair with an LF at the start of the
 * next); a blank line dispatches the event; lines starting with ":" are comments (the
 * api's `: hb` heartbeats); several `data:` lines join with "\n"; one optional space
 * after the colon is dropped. Chunks can split anywhere, including inside a field name
 * or a multi-byte character (the caller decodes with `TextDecoder(..., {stream: true})`).
 *
 * It only splits text into raw events. It never evaluates anything: payloads are parsed
 * with JSON.parse by the caller, and unknown event names are dropped there.
 */

export interface RawSseEvent {
  event: string;
  data: string;
}

export class SseParser {
  private buffer = '';
  private pendingCr = false;
  private eventName = '';
  private dataLines: string[] = [];
  private hasData = false;

  /** Feed decoded text; returns the events completed by this chunk, in order. */
  push(text: string): RawSseEvent[] {
    const out: RawSseEvent[] = [];
    let s = text;
    // A CR that ended the previous chunk already closed its line; skip a following LF.
    if (this.pendingCr) {
      this.pendingCr = false;
      if (s.startsWith('\n')) s = s.slice(1);
    }
    this.buffer += s;
    let start = 0;
    for (let i = 0; i < this.buffer.length; i++) {
      const c = this.buffer[i];
      if (c !== '\n' && c !== '\r') continue;
      const line = this.buffer.slice(start, i);
      if (c === '\r') {
        if (i + 1 < this.buffer.length) {
          if (this.buffer[i + 1] === '\n') i++;
        } else {
          this.pendingCr = true;
        }
      }
      start = i + 1;
      const ev = this.line(line);
      if (ev) out.push(ev);
    }
    this.buffer = this.buffer.slice(start);
    return out;
  }

  /** End of stream: an event without its final blank line is discarded (as in browsers). */
  end(): void {
    this.buffer = '';
    this.pendingCr = false;
    this.reset();
  }

  private reset() {
    this.eventName = '';
    this.dataLines = [];
    this.hasData = false;
  }

  private line(line: string): RawSseEvent | null {
    if (line === '') {
      if (!this.hasData) {
        this.reset();
        return null;
      }
      const ev = { event: this.eventName || 'message', data: this.dataLines.join('\n') };
      this.reset();
      return ev;
    }
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.eventName = value;
    else if (field === 'data') {
      this.dataLines.push(value);
      this.hasData = true;
    }
    // id and retry are not used by this client; other fields are ignored per the spec.
    return null;
  }
}
